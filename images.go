package main

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"strings"
	"syscall/js"
	"time"

	"github.com/klauspost/compress/gzip"
	"github.com/klauspost/compress/zstd"
	"github.com/pierrec/lz4/v4"
	"github.com/ulikunitz/xz"
)

const bufferSize = 4 * 1024 * 1024

type blobReader struct {
	blob  js.Value
	size  int64
	host  js.Value
	debug bool
	reads *int
}

// cachedReaderAt coalesces small ReadAt calls (such as archive/zip's 4 KiB
// flate reads) into large sequential window reads so JS/WASM/SAF crossings
// stay proportional to fileSize/window instead of fileSize/4KiB.
type cachedReaderAt struct {
	source io.ReaderAt
	size   int64
	window int
	offset int64
	data   []byte
}

func (c *cachedReaderAt) fill(off int64) error {
	remaining := c.size - off
	want := int(min(int64(c.window), remaining))
	if cap(c.data) < want {
		c.data = make([]byte, want)
	} else {
		c.data = c.data[:want]
	}
	n, err := c.source.ReadAt(c.data, off)
	c.offset = off
	c.data = c.data[:n]
	if err != nil && err != io.EOF {
		return err
	}
	return nil
}

func (c *cachedReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		return 0, fmt.Errorf("negative offset %d", off)
	}
	if off >= c.size {
		return 0, io.EOF
	}
	total := 0
	for total < len(p) && off < c.size {
		if off < c.offset || off >= c.offset+int64(len(c.data)) {
			if err := c.fill(off); err != nil {
				return total, err
			}
			if len(c.data) == 0 {
				return total, io.EOF
			}
		}
		n := copy(p[total:], c.data[off-c.offset:])
		total += n
		off += int64(n)
	}
	if total < len(p) {
		return total, io.EOF
	}
	return total, nil
}

func isDebugEnabled(host js.Value, fallback bool) bool {
	if host.Truthy() {
		if fn := host.Get("isDebug"); fn.Type() == js.TypeFunction {
			return host.Call("isDebug").Truthy()
		}
	}
	return fallback
}

func debugLog(host js.Value, enabled bool, message string) {
	if !enabled {
		return
	}
	if console := js.Global().Get("console"); console.Truthy() {
		console.Call("log", "[wasm] "+message)
	}
	if host.Truthy() {
		host.Call("log", "D", "[DBG] "+message)
	}
}

type outputWriter struct{ host js.Value }

type extractionProgress struct {
	host        js.Value
	done, total uint64
	percent     int
}

func (progress *extractionProgress) Write(data []byte) (int, error) {
	progress.done += uint64(len(data))
	if progress.total > 0 {
		percent := min(99, int(float64(progress.done)/float64(progress.total)*100))
		if percent > progress.percent {
			progress.percent = percent
			progress.host.Call("progress", percent)
		}
	}
	return len(data), nil
}

func (writer outputWriter) Write(buffer []byte) (int, error) {
	data := js.Global().Get("Uint8Array").New(len(buffer))
	js.CopyBytesToJS(data, buffer)
	if _, err := await(writer.host.Call("write", data)); err != nil {
		return 0, err
	}
	return len(buffer), nil
}

func (reader blobReader) ReadAt(buffer []byte, offset int64) (int, error) {
	if offset >= reader.size {
		return 0, io.EOF
	}
	readIndex := 0
	if reader.reads != nil {
		*reader.reads++
		readIndex = *reader.reads
	}
	end := min(reader.size, offset+int64(len(buffer)))
	if isDebugEnabled(reader.host, reader.debug) && readIndex <= 3 {
		debugLog(reader.host, true, fmt.Sprintf("ReadAt #%d start offset=%d end=%d len=%d", readIndex, offset, end, end-offset))
	}
	started := time.Now()
	data, err := await(reader.blob.Call("slice", float64(offset), float64(offset+int64(len(buffer)))).Call("arrayBuffer"))
	elapsed := time.Since(started)
	if err != nil {
		debugLog(reader.host, isDebugEnabled(reader.host, reader.debug), fmt.Sprintf("ReadAt #%d ERROR offset=%d len=%d dur=%dms err=%v", readIndex, offset, end-offset, elapsed.Milliseconds(), err))
		return 0, err
	}
	count := js.CopyBytesToGo(buffer, js.Global().Get("Uint8Array").New(data))
	if isDebugEnabled(reader.host, reader.debug) && (readIndex <= 3 || elapsed >= 500*time.Millisecond) {
		debugLog(reader.host, true, fmt.Sprintf("ReadAt #%d done offset=%d count=%d dur=%dms", readIndex, offset, count, elapsed.Milliseconds()))
	}
	if count < len(buffer) {
		return count, io.EOF
	}
	return count, nil
}

const (
	gzipAlignment = 4096
	gzipMargin    = 128
)

type jsSlabWriter struct {
	parts js.Value
	buf   []byte
	total int
}

func (w *jsSlabWriter) emit(data []byte) {
	if len(data) == 0 {
		return
	}
	arr := js.Global().Get("Uint8Array").New(len(data))
	js.CopyBytesToJS(arr, data)
	w.parts.Call("push", arr)
}

func (w *jsSlabWriter) Write(p []byte) (int, error) {
	w.total += len(p)
	remaining := p
	for len(remaining) > 0 {
		space := cap(w.buf) - len(w.buf)
		if space == 0 {
			w.emit(w.buf)
			w.buf = w.buf[:0]
			space = cap(w.buf)
		}
		n := min(space, len(remaining))
		w.buf = append(w.buf, remaining[:n]...)
		remaining = remaining[n:]
	}
	return len(p), nil
}

func (w *jsSlabWriter) flush() {
	if len(w.buf) > 0 {
		w.emit(w.buf)
		w.buf = w.buf[:0]
	}
}

func deflateWorstCase(n int64) int64 {
	return n + (n/16384+1)*5 + 32
}

func gzipChunk(job js.Value) (js.Value, error) {
	blob := job.Get("file")
	size := int64(blob.Get("size").Float())
	source := blobReader{blob: blob, size: size}
	level := job.Get("level").Int()

	limitVal := job.Get("limit")
	if limitVal.IsUndefined() || limitVal.IsNull() || limitVal.Float() <= 0 {
		var compressed bytes.Buffer
		writer, err := gzip.NewWriterLevel(&compressed, level)
		if err != nil {
			return js.Undefined(), err
		}
		if _, err = io.CopyBuffer(writer, io.NewSectionReader(source, 0, source.size), make([]byte, bufferSize)); err != nil {
			return js.Undefined(), err
		}
		if err = writer.Close(); err != nil {
			return js.Undefined(), err
		}
		data := js.Global().Get("Uint8Array").New(compressed.Len())
		js.CopyBytesToJS(data, compressed.Bytes())
		return data, nil
	}

	compressedLimit := int64(limitVal.Float())
	offset := int64(0)
	if offsetVal := job.Get("offset"); !offsetVal.IsUndefined() && !offsetVal.IsNull() {
		offset = int64(offsetVal.Float())
	}
	rawLimit := compressedLimit
	if rawVal := job.Get("rawLimit"); !rawVal.IsUndefined() && !rawVal.IsNull() && rawVal.Float() > 0 {
		rawLimit = int64(rawVal.Float())
	}
	remainingFile := size - offset
	if remainingFile <= 0 {
		return js.Undefined(), fmt.Errorf("gzip offset %d out of range for size %d", offset, size)
	}
	maxRaw := min(remainingFile, rawLimit)

	slabCap := int(min(int64(bufferSize), max(compressedLimit, gzipAlignment)))
	slab := &jsSlabWriter{
		parts: js.Global().Get("Array").New(),
		buf:   make([]byte, 0, slabCap),
	}
	writer, err := gzip.NewWriterLevel(slab, level)
	if err != nil {
		return js.Undefined(), err
	}

	readBuf := make([]byte, int(min(int64(bufferSize), maxRaw)))
	section := io.NewSectionReader(source, offset, maxRaw)
	var consumed, unflushed int64
	for consumed < maxRaw {
		left := maxRaw - consumed
		step := min(int64(len(readBuf)), left)
		if offset+consumed+step < size && step >= gzipAlignment {
			step = (step / gzipAlignment) * gzipAlignment
		}
		if int64(slab.total)+deflateWorstCase(unflushed+step)+gzipMargin > compressedLimit {
			if unflushed > 0 {
				if err := writer.Flush(); err != nil {
					return js.Undefined(), err
				}
				unflushed = 0
			}
			budget := compressedLimit - int64(slab.total) - gzipMargin
			if budget <= 32 {
				break
			}
			safeRaw := budget - (budget/16384+1)*5 - 32
			if safeRaw <= 0 {
				break
			}
			if step > safeRaw {
				step = (safeRaw / gzipAlignment) * gzipAlignment
			}
			if step <= 0 {
				break
			}
		}
		n, readErr := io.ReadFull(section, readBuf[:step])
		if n > 0 {
			if _, err := writer.Write(readBuf[:n]); err != nil {
				return js.Undefined(), err
			}
			consumed += int64(n)
			unflushed += int64(n)
		}
		if readErr == io.EOF || readErr == io.ErrUnexpectedEOF {
			break
		}
		if readErr != nil {
			return js.Undefined(), readErr
		}
	}
	if err := writer.Close(); err != nil {
		return js.Undefined(), err
	}
	slab.flush()
	if consumed == 0 || int64(slab.total) > compressedLimit {
		return js.Undefined(), fmt.Errorf("Fastboot download limit is too small for gzip")
	}

	result := js.Global().Get("Object").New()
	result.Set("parts", slab.parts)
	result.Set("consumed", float64(consumed))
	return result, nil
}

func processImage(job, host js.Value) (any, error) {
	blob := job.Get("file")
	debug := job.Get("debug").Truthy()
	reads := 0
	source := blobReader{
		blob:  blob,
		size:  int64(blob.Get("size").Float()),
		host:  host,
		debug: debug,
		reads: &reads,
	}
	section := io.NewSectionReader(source, 0, source.size)
	if job.Get("kind").String() == "hash" {
		started := time.Now()
		debugLog(host, isDebugEnabled(host, debug), fmt.Sprintf("hash start size=%d buffer=%d", source.size, bufferSize))
		digest := sha256.New()
		progress := &extractionProgress{host: host, total: uint64(source.size)}
		buf := make([]byte, bufferSize)
		var done int64
		lastReport := started
		for {
			n, readErr := section.Read(buf)
			if n > 0 {
				digest.Write(buf[:n])
				progress.Write(buf[:n])
				done += int64(n)
				if isDebugEnabled(host, debug) && (time.Since(lastReport) >= 2*time.Second || done == source.size) {
					elapsed := time.Since(started)
					mbps := 0.0
					if elapsed > 0 {
						mbps = float64(done) / (1024 * 1024) / elapsed.Seconds()
					}
					pct := 100
					if source.size > 0 {
						pct = int(float64(done) / float64(source.size) * 100)
					}
					debugLog(host, true, fmt.Sprintf("hash progress %d/%d (%d%%) reads=%d elapsed=%dms speed=%.2f MiB/s", done, source.size, pct, reads, elapsed.Milliseconds(), mbps))
					lastReport = time.Now()
				}
			}
			if readErr == io.EOF {
				break
			}
			if readErr != nil {
				debugLog(host, isDebugEnabled(host, debug), fmt.Sprintf("hash ERROR after done=%d reads=%d err=%v", done, reads, readErr))
				return nil, readErr
			}
		}
		sum := hex.EncodeToString(digest.Sum(nil))
		debugLog(host, isDebugEnabled(host, debug), fmt.Sprintf("hash done size=%d reads=%d elapsed=%dms sha256=%s...", source.size, reads, time.Since(started).Milliseconds(), sum[:min(12, len(sum))]))
		return sum, nil
	}
	name := job.Get("name").String()
	progress := &extractionProgress{host: host, total: uint64(source.size)}
	input := bufio.NewReaderSize(io.TeeReader(section, progress), bufferSize)
	var destination io.Writer = outputWriter{host}
	wanted := map[string]bool{}
	names := job.Get("wanted")
	for index := 0; index < names.Length(); index++ {
		wanted[names.Index(index).String()] = true
	}
	found := []string{}
	write := func(path string, input io.Reader) error {
		if !wanted[path] {
			return nil
		}
		for _, seen := range found {
			if seen == path {
				return fmt.Errorf("Duplicate archive member %s", path)
			}
		}
		found = append(found, path)
		if _, err := await(host.Call("open", path)); err != nil {
			return err
		}
		output := bufio.NewWriterSize(destination, bufferSize)
		if _, err := io.Copy(output, input); err != nil {
			return err
		}
		if err := output.Flush(); err != nil {
			return err
		}
		_, err := await(host.Call("close"))
		return err
	}
	switch {
	case strings.HasSuffix(name, ".zip"):
		cached := &cachedReaderAt{source: source, size: source.size, window: bufferSize}
		archive, err := zip.NewReader(cached, source.size)
		if err != nil {
			return nil, err
		}
		progress.total = 0
		var selected []*zip.File
		for _, member := range archive.File {
			path := strings.TrimPrefix(member.Name, "./")
			if !wanted[path] || !member.Mode().IsRegular() {
				continue
			}
			if member.UncompressedSize64 > math.MaxUint64-progress.total {
				return nil, fmt.Errorf("ZIP image sizes overflow")
			}
			progress.total += member.UncompressedSize64
			selected = append(selected, member)
		}
		destination = io.MultiWriter(destination, progress)
		for _, member := range selected {
			stream, err := member.Open()
			if err != nil {
				return nil, err
			}
			err = write(strings.TrimPrefix(member.Name, "./"), stream)
			stream.Close()
			if err != nil {
				return nil, err
			}
		}
	case strings.HasSuffix(name, ".tar.gz") || strings.HasSuffix(name, ".tgz"):
		stream, err := gzip.NewReader(input)
		if err != nil {
			return nil, err
		}
		defer stream.Close()
		archive := tar.NewReader(stream)
		strip := job.Get("strip").Int()
		for {
			header, err := archive.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				return nil, err
			}
			parts := strings.Split(header.Name, "/")
			if len(parts) <= strip || header.Typeflag != tar.TypeReg {
				continue
			}
			path := strings.Join(parts[strip:], "/")
			if err = write(path, archive); err != nil {
				return nil, err
			}
		}
	case strings.HasSuffix(name, ".zst"):
		stream, err := zstd.NewReader(input, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(256<<20))
		if err != nil {
			return nil, err
		}
		defer stream.Close()
		if err = write(strings.TrimSuffix(name, ".zst"), stream); err != nil {
			return nil, err
		}
	case strings.HasSuffix(name, ".gz"):
		stream, err := gzip.NewReader(input)
		if err != nil {
			return nil, err
		}
		defer stream.Close()
		if err = write(strings.TrimSuffix(name, ".gz"), stream); err != nil {
			return nil, err
		}
	case strings.HasSuffix(name, ".xz"):
		stream, err := xz.NewReader(input)
		if err != nil {
			return nil, err
		}
		if err = write(strings.TrimSuffix(name, ".xz"), stream); err != nil {
			return nil, err
		}
	case strings.HasSuffix(name, ".lz4"):
		stream := lz4.NewReader(input)
		if err := write(strings.TrimSuffix(name, ".lz4"), stream); err != nil {
			return nil, err
		}
	default:
		if err := write(name, input); err != nil {
			return nil, err
		}
	}
	host.Call("progress", 100)
	debugLog(host, isDebugEnabled(host, debug), fmt.Sprintf("extract done name=%s reads=%d", name, reads))
	return found, nil
}
