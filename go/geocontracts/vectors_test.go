package geocontracts

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type vectorCase struct {
	ID        string  `json:"id"`
	Type      string  `json:"type"`
	Input     string  `json:"input"`
	InputB64  *string `json:"input_b64"`
	Canonical string  `json:"canonical"`
	Error     string  `json:"error"`
}

type vectorFile struct {
	Positive []vectorCase `json:"positive"`
	Negative []vectorCase `json:"negative"`
}

func loadVectors(t *testing.T) vectorFile {
	t.Helper()
	p := filepath.Join("..", "testdata", "vectors.json")
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read vectors.json: %v", err)
	}
	var vf vectorFile
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("parse vectors.json: %v", err)
	}
	return vf
}

func vectorInput(t *testing.T, c vectorCase) []byte {
	t.Helper()
	if c.InputB64 != nil {
		b, err := base64.StdEncoding.DecodeString(*c.InputB64)
		if err != nil {
			t.Fatalf("%s: bad input_b64: %v", c.ID, err)
		}
		return b
	}
	return []byte(c.Input)
}

func TestPositiveVectorsRoundtripToCanonicalBytes(t *testing.T) {
	vf := loadVectors(t)
	if len(vf.Positive) < 20 {
		t.Fatalf("expected >= 20 positive vectors, got %d", len(vf.Positive))
	}
	for _, c := range vf.Positive {
		out, err := RoundtripNamed(c.Type, vectorInput(t, c))
		if err != nil {
			t.Fatalf("%s (%s): unexpected decode error: %v", c.ID, c.Type, err)
		}
		if string(out) != c.Canonical {
			t.Fatalf("%s (%s):\n  got:  %s\n  want: %s", c.ID, c.Type, string(out), c.Canonical)
		}
		again, err := RoundtripNamed(c.Type, []byte(c.Canonical))
		if err != nil {
			t.Fatalf("%s (%s) fixed point error: %v", c.ID, c.Type, err)
		}
		if string(again) != c.Canonical {
			t.Fatalf("%s (%s) fixed point mismatch:\n  got:  %s\n  want: %s", c.ID, c.Type, string(again), c.Canonical)
		}
	}
}

func TestNegativeVectorsRejectWithDeclaredClass(t *testing.T) {
	vf := loadVectors(t)
	if len(vf.Negative) == 0 {
		t.Fatalf("expected negative vectors")
	}
	for _, c := range vf.Negative {
		out, err := RoundtripNamed(c.Type, vectorInput(t, c))
		if err == nil {
			t.Fatalf("%s (%s): expected error %q, but accepted as %s", c.ID, c.Type, c.Error, string(out))
		}
		var de *DecodeError
		if !errors.As(err, &de) {
			t.Fatalf("%s (%s): expected *DecodeError, got %T (%v)", c.ID, c.Type, err, err)
		}
		if string(de.Class) != c.Error {
			t.Fatalf("%s (%s): got error class %q, want %q (err: %v)", c.ID, c.Type, de.Class, c.Error, err)
		}
	}
}
