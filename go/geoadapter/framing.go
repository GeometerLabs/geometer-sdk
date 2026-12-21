package geoadapter

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// DefaultMaxFrame matches geo_contracts::framing::DEFAULT_MAX_FRAME (1 MiB).
const DefaultMaxFrame uint32 = 1 << 20

// Framing errors returned by ReadFrame and WriteFrame.
var (
	// ErrFrameTooLarge is returned when a frame's declared or actual payload exceeds max.
	ErrFrameTooLarge = errors.New("frame exceeds maximum size")
	// ErrTruncated is returned when EOF occurs mid-header or mid-payload.
	ErrTruncated = errors.New("truncated frame")
)

// ReadFrame reads a 4-byte big-endian length-prefixed frame from r.
// Returns io.EOF on a clean end-of-stream at a frame boundary, ErrTruncated
// if EOF occurs mid-frame, or ErrFrameTooLarge before allocating if length > max.
func ReadFrame(r io.Reader, max uint32) ([]byte, error) {
	if max == 0 {
		max = DefaultMaxFrame
	}
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		if errors.Is(err, io.EOF) {
			return nil, io.EOF
		}
		if errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, ErrTruncated
		}
		return nil, err
	}
	size := binary.BigEndian.Uint32(hdr[:])
	if size > max {
		return nil, fmt.Errorf("%w: %d > %d", ErrFrameTooLarge, size, max)
	}
	if size == 0 {
		return nil, nil
	}
	buf := make([]byte, size)
	if _, err := io.ReadFull(r, buf); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, ErrTruncated
		}
		return nil, err
	}
	return buf, nil
}

// WriteFrame writes a 4-byte big-endian length-prefixed frame to w.
func WriteFrame(w io.Writer, payload []byte, max uint32) error {
	if max == 0 {
		max = DefaultMaxFrame
	}
	if uint64(len(payload)) > uint64(max) {
		return fmt.Errorf("%w: %d > %d", ErrFrameTooLarge, len(payload), max)
	}
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(payload)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := w.Write(payload); err != nil {
			return err
		}
	}
	return nil
}
