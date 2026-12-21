// Package geocontracts implements canonical JSON encoding and decoding for
// Geometer geo/2 contract types (hand-written runtime; mirrors
// crates/geo-contracts/src/{json,value,codec,error}.rs and
// contracts/ts/src/canon.ts).
//
// Numbers stay lexical, 64-bit integers are decimal strings, object keys sort
// by UTF-8 bytes, duplicate keys and lone surrogates are rejected, and nesting
// deeper than MaxDepth is rejected. Shared fixtures in contracts/fixtures/vectors.json
// verify byte-for-byte parity with Rust, TypeScript, and Python.
package geocontracts

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"math"
	"slices"
	"strconv"
	"unicode/utf8"
)

const (
	MaxDepth        = 64
	MaxNumericChars = 1000
)

// ErrorClass classifies codec decode errors consistently across languages.
type ErrorClass string

const (
	ErrSyntax         ErrorClass = "syntax"
	ErrDuplicateKey   ErrorClass = "duplicate_key"
	ErrDepth          ErrorClass = "depth"
	ErrUnknownField   ErrorClass = "unknown_field"
	ErrMissingField   ErrorClass = "missing_field"
	ErrType           ErrorClass = "type"
	ErrRange          ErrorClass = "range"
	ErrNonCanonical   ErrorClass = "non_canonical"
	ErrInvalidId      ErrorClass = "invalid_id"
	ErrInvalidDigest  ErrorClass = "invalid_digest"
	ErrUnknownVariant ErrorClass = "unknown_variant"
	ErrNaN            ErrorClass = "nan"
	ErrFrameTooLarge  ErrorClass = "frame_too_large"
)

// DecodeError is returned by Parse and all Decode* functions.
type DecodeError struct {
	Class ErrorClass
	Path  string
	Msg   string
}

func (e *DecodeError) Error() string {
	return fmt.Sprintf("%s at %s: %s", e.Class, e.Path, e.Msg)
}

func decErr(cls ErrorClass, path, msg string) error {
	return &DecodeError{Class: cls, Path: path, Msg: msg}
}

// ------------------------------------------------------------------ JSON AST

type JsonKind uint8

const (
	JsonNull JsonKind = iota
	JsonBool
	JsonNum
	JsonStr
	JsonArr
	JsonObj
)

// Json is a strict JSON AST node that keeps numbers lexical.
type Json struct {
	Kind JsonKind
	Bool bool
	Str  string // holds text for JsonStr and lexical digits for JsonNum
	Arr  []Json
	Obj  map[string]Json
}

func (j Json) kindName() string {
	switch j.Kind {
	case JsonNull:
		return "null"
	case JsonBool:
		return "bool"
	case JsonNum:
		return "number"
	case JsonStr:
		return "string"
	case JsonArr:
		return "array"
	case JsonObj:
		return "object"
	default:
		return "unknown"
	}
}

func JNull() Json                  { return Json{Kind: JsonNull} }
func JBool(b bool) Json            { return Json{Kind: JsonBool, Bool: b} }
func JNum(lex string) Json         { return Json{Kind: JsonNum, Str: lex} }
func JStr(s string) Json           { return Json{Kind: JsonStr, Str: s} }
func JArr(a []Json) Json           { return Json{Kind: JsonArr, Arr: a} }
func JObj(m map[string]Json) Json  { return Json{Kind: JsonObj, Obj: m} }

// ------------------------------------------------------------------ parser

type parser struct {
	b []byte
	i int
}

func (p *parser) syntax(msg string) error {
	return decErr(ErrSyntax, "$", fmt.Sprintf("%s at byte %d", msg, p.i))
}

func (p *parser) ws() {
	for p.i < len(p.b) {
		switch p.b[p.i] {
		case ' ', '\t', '\n', '\r':
			p.i++
		default:
			return
		}
	}
}

func (p *parser) hex4() (uint32, error) {
	if p.i+4 > len(p.b) {
		return 0, p.syntax("short \\u escape")
	}
	var n uint32
	for k := 0; k < 4; k++ {
		c := p.b[p.i+k]
		var d uint32
		switch {
		case c >= '0' && c <= '9':
			d = uint32(c - '0')
		case c >= 'a' && c <= 'f':
			d = uint32(c - 'a' + 10)
		case c >= 'A' && c <= 'F':
			d = uint32(c - 'A' + 10)
		default:
			return 0, p.syntax("bad \\u escape")
		}
		n = n*16 + d
	}
	p.i += 4
	return n, nil
}

func (p *parser) str() (string, error) {
	p.i++ // opening quote
	var out []byte
	for {
		if p.i >= len(p.b) {
			return "", p.syntax("unterminated string")
		}
		c := p.b[p.i]
		if c == '"' {
			p.i++
			if !utf8.Valid(out) {
				return "", p.syntax("invalid UTF-8")
			}
			return string(out), nil
		}
		if c == '\\' {
			p.i++
			if p.i >= len(p.b) {
				return "", p.syntax("bad escape")
			}
			e := p.b[p.i]
			p.i++
			var r rune
			switch e {
			case '"':
				r = '"'
			case '\\':
				r = '\\'
			case '/':
				r = '/'
			case 'b':
				r = '\b'
			case 'f':
				r = '\f'
			case 'n':
				r = '\n'
			case 'r':
				r = '\r'
			case 't':
				r = '\t'
			case 'u':
				hi, err := p.hex4()
				if err != nil {
					return "", err
				}
				if hi >= 0xD800 && hi < 0xDC00 {
					if p.i+2 > len(p.b) || p.b[p.i] != '\\' || p.b[p.i+1] != 'u' {
						return "", p.syntax("lone high surrogate")
					}
					p.i += 2
					lo, err := p.hex4()
					if err != nil {
						return "", err
					}
					if lo < 0xDC00 || lo >= 0xE000 {
						return "", p.syntax("invalid low surrogate")
					}
					r = rune(0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00))
				} else if hi >= 0xDC00 && hi < 0xE000 {
					return "", p.syntax("lone low surrogate")
				} else {
					r = rune(hi)
				}
			default:
				return "", p.syntax("bad escape")
			}
			var buf [4]byte
			n := utf8.EncodeRune(buf[:], r)
			out = append(out, buf[:n]...)
			continue
		}
		if c < 0x20 {
			return "", p.syntax("control character in string")
		}
		out = append(out, c)
		p.i++
	}
}

func (p *parser) lit(word string, val Json) (Json, error) {
	if p.i+len(word) > len(p.b) || string(p.b[p.i:p.i+len(word)]) != word {
		return Json{}, p.syntax("invalid literal")
	}
	p.i += len(word)
	return val, nil
}

func (p *parser) num() (Json, error) {
	start := p.i
	if p.i < len(p.b) && p.b[p.i] == '-' {
		p.i++
	}
	if p.i >= len(p.b) {
		return Json{}, p.syntax("invalid number")
	}
	if p.b[p.i] == '0' {
		p.i++
	} else if p.b[p.i] >= '1' && p.b[p.i] <= '9' {
		for p.i < len(p.b) && p.b[p.i] >= '0' && p.b[p.i] <= '9' {
			p.i++
		}
	} else {
		return Json{}, p.syntax("invalid number")
	}
	if p.i < len(p.b) && p.b[p.i] == '.' {
		p.i++
		d := p.i
		for p.i < len(p.b) && p.b[p.i] >= '0' && p.b[p.i] <= '9' {
			p.i++
		}
		if d == p.i {
			return Json{}, p.syntax("invalid fraction")
		}
	}
	if p.i < len(p.b) && (p.b[p.i] == 'e' || p.b[p.i] == 'E') {
		p.i++
		if p.i < len(p.b) && (p.b[p.i] == '+' || p.b[p.i] == '-') {
			p.i++
		}
		d := p.i
		for p.i < len(p.b) && p.b[p.i] >= '0' && p.b[p.i] <= '9' {
			p.i++
		}
		if d == p.i {
			return Json{}, p.syntax("invalid exponent")
		}
	}
	return JNum(string(p.b[start:p.i])), nil
}

func (p *parser) value(depth int) (Json, error) {
	if depth > MaxDepth {
		return Json{}, decErr(ErrDepth, "$", fmt.Sprintf("nesting deeper than %d", MaxDepth))
	}
	p.ws()
	if p.i >= len(p.b) {
		return Json{}, p.syntax("unexpected end")
	}
	c := p.b[p.i]
	switch {
	case c == 'n':
		return p.lit("null", JNull())
	case c == 't':
		return p.lit("true", JBool(true))
	case c == 'f':
		return p.lit("false", JBool(false))
	case c == '"':
		s, err := p.str()
		if err != nil {
			return Json{}, err
		}
		return JStr(s), nil
	case c == '[':
		p.i++
		arr := []Json{}
		p.ws()
		if p.i < len(p.b) && p.b[p.i] == ']' {
			p.i++
			return JArr(arr), nil
		}
		for {
			v, err := p.value(depth + 1)
			if err != nil {
				return Json{}, err
			}
			arr = append(arr, v)
			p.ws()
			if p.i >= len(p.b) {
				return Json{}, p.syntax("expected , or ]")
			}
			if p.b[p.i] == ',' {
				p.i++
			} else if p.b[p.i] == ']' {
				p.i++
				return JArr(arr), nil
			} else {
				return Json{}, p.syntax("expected , or ]")
			}
		}
	case c == '{':
		p.i++
		m := map[string]Json{}
		p.ws()
		if p.i < len(p.b) && p.b[p.i] == '}' {
			p.i++
			return JObj(m), nil
		}
		for {
			p.ws()
			if p.i >= len(p.b) || p.b[p.i] != '"' {
				return Json{}, p.syntax("expected object key")
			}
			k, err := p.str()
			if err != nil {
				return Json{}, err
			}
			p.ws()
			if p.i >= len(p.b) || p.b[p.i] != ':' {
				return Json{}, p.syntax("expected :")
			}
			p.i++
			v, err := p.value(depth + 1)
			if err != nil {
				return Json{}, err
			}
			if _, exists := m[k]; exists {
				return Json{}, decErr(ErrDuplicateKey, "$", fmt.Sprintf("duplicate key %q", k))
			}
			m[k] = v
			p.ws()
			if p.i >= len(p.b) {
				return Json{}, p.syntax("expected , or }")
			}
			if p.b[p.i] == ',' {
				p.i++
			} else if p.b[p.i] == '}' {
				p.i++
				return JObj(m), nil
			} else {
				return Json{}, p.syntax("expected , or }")
			}
		}
	case c == '-' || (c >= '0' && c <= '9'):
		return p.num()
	default:
		return Json{}, p.syntax(fmt.Sprintf("unexpected byte 0x%02x", c))
	}
}

// Parse parses one strict JSON document; trailing non-whitespace is rejected.
func Parse(b []byte) (Json, error) {
	p := parser{b: b}
	v, err := p.value(0)
	if err != nil {
		return Json{}, err
	}
	p.ws()
	if p.i != len(p.b) {
		return Json{}, p.syntax("trailing data")
	}
	return v, nil
}

// ------------------------------------------------------------ canonical writer

func writeStr(out *bytes.Buffer, s string) {
	out.WriteByte('"')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '"':
			out.WriteString(`\"`)
		case '\\':
			out.WriteString(`\\`)
		case 0x08:
			out.WriteString(`\b`)
		case 0x0c:
			out.WriteString(`\f`)
		case '\n':
			out.WriteString(`\n`)
		case '\r':
			out.WriteString(`\r`)
		case '\t':
			out.WriteString(`\t`)
		default:
			if c < 0x20 {
				fmt.Fprintf(out, `\u%04x`, c)
			} else {
				out.WriteByte(c)
			}
		}
	}
	out.WriteByte('"')
}

func writeJson(out *bytes.Buffer, j Json) {
	switch j.Kind {
	case JsonNull:
		out.WriteString("null")
	case JsonBool:
		if j.Bool {
			out.WriteString("true")
		} else {
			out.WriteString("false")
		}
	case JsonNum:
		out.WriteString(j.Str)
	case JsonStr:
		writeStr(out, j.Str)
	case JsonArr:
		out.WriteByte('[')
		for i, x := range j.Arr {
			if i > 0 {
				out.WriteByte(',')
			}
			writeJson(out, x)
		}
		out.WriteByte(']')
	case JsonObj:
		out.WriteByte('{')
		keys := make([]string, 0, len(j.Obj))
		for k := range j.Obj {
			keys = append(keys, k)
		}
		// Go string comparison is lexicographic over UTF-8 bytes, matching canonical order.
		slices.Sort(keys)
		for i, k := range keys {
			if i > 0 {
				out.WriteByte(',')
			}
			writeStr(out, k)
			out.WriteByte(':')
			writeJson(out, j.Obj[k])
		}
		out.WriteByte('}')
	}
}

// ToCanonical serializes a Json tree into canonical bytes (UTF-8 sorted keys, no whitespace).
func ToCanonical(j Json) []byte {
	var out bytes.Buffer
	writeJson(&out, j)
	return out.Bytes()
}

// -------------------------------------------------------------------- Value

type ValueTag string

const (
	ValueNull   ValueTag = "null"
	ValueAbsent ValueTag = "absent"
	ValueBool   ValueTag = "bool"
	ValueInt    ValueTag = "int"
	ValueDec    ValueTag = "dec"
	ValueF64    ValueTag = "f64"
	ValueStr    ValueTag = "str"
	ValueBytes  ValueTag = "bytes"
	ValueList   ValueTag = "list"
	ValueMap    ValueTag = "map"
	ValueRef    ValueTag = "ref"
)

// Value is a portable tagged value (architecture §4.2).
type Value struct {
	Tag     ValueTag
	Bool    bool
	Str     string // Int decimal text, Dec decimal text, or Str text
	F64Bits uint64
	Bytes   []byte
	List    []Value
	Map     map[string]Value
	RefNs   string
	RefKind string
	RefKey  []Value
}

func ValNull() Value                     { return Value{Tag: ValueNull} }
func ValAbsent() Value                   { return Value{Tag: ValueAbsent} }
func ValBool(b bool) Value               { return Value{Tag: ValueBool, Bool: b} }
func ValInt(decimalText string) Value    { return Value{Tag: ValueInt, Str: decimalText} }
func ValInt64(n int64) Value             { return Value{Tag: ValueInt, Str: strconv.FormatInt(n, 10)} }
func ValUint64(n uint64) Value           { return Value{Tag: ValueInt, Str: strconv.FormatUint(n, 10)} }
func ValDec(decimalText string) Value    { return Value{Tag: ValueDec, Str: decimalText} }
func ValF64Bits(bits uint64) Value       { return Value{Tag: ValueF64, F64Bits: bits} }
func ValStr(s string) Value              { return Value{Tag: ValueStr, Str: s} }
func ValBytes(b []byte) Value            { return Value{Tag: ValueBytes, Bytes: b} }
func ValList(xs []Value) Value           { return Value{Tag: ValueList, List: xs} }
func ValMap(m map[string]Value) Value    { return Value{Tag: ValueMap, Map: m} }
func ValRef(ns, kind string, key []Value) Value {
	return Value{Tag: ValueRef, RefNs: ns, RefKind: kind, RefKey: key}
}

// ValidIntText returns true iff s is canonical integer decimal text.
func ValidIntText(s string) bool {
	if s == "" || s == "-0" {
		return false
	}
	d := s
	if d[0] == '-' {
		d = d[1:]
	}
	if d == "" {
		return false
	}
	if len(d) > 1 && d[0] == '0' {
		return false
	}
	for i := 0; i < len(d); i++ {
		if d[i] < '0' || d[i] > '9' {
			return false
		}
	}
	return true
}

// ValidDecText returns true iff s is canonical exact decimal text with fraction digits.
func ValidDecText(s string) bool {
	dot := -1
	for i := 0; i < len(s); i++ {
		if s[i] == '.' {
			dot = i
			break
		}
	}
	if dot < 0 {
		return false
	}
	intPart := s[:dot]
	fracPart := s[dot+1:]
	neg := len(intPart) > 0 && intPart[0] == '-'
	id := intPart
	if neg {
		id = intPart[1:]
	}
	if id == "" || fracPart == "" {
		return false
	}
	if len(id) > 1 && id[0] == '0' {
		return false
	}
	allZero := true
	for i := 0; i < len(id); i++ {
		if id[i] < '0' || id[i] > '9' {
			return false
		}
		if id[i] != '0' {
			allZero = false
		}
	}
	for i := 0; i < len(fracPart); i++ {
		if fracPart[i] < '0' || fracPart[i] > '9' {
			return false
		}
		if fracPart[i] != '0' {
			allZero = false
		}
	}
	if neg && allZero {
		return false
	}
	return true
}

func decodeBase64Strict(s, path string) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil, decErr(ErrNonCanonical, path, "invalid base64")
	}
	if base64.StdEncoding.EncodeToString(raw) != s {
		return nil, decErr(ErrNonCanonical, path, "non-canonical base64")
	}
	return raw, nil
}

// EncodeValue encodes a tagged Value into its canonical JSON AST representation.
// A zero-valued Value (Tag == "") defaults safely to ValueNull instead of panicking;
// unknown non-empty tags still panic to surface programmer errors early.
func EncodeValue(v Value) Json {
	switch v.Tag {
	case "", ValueNull:
		return JArr([]Json{JStr("null")})
	case ValueAbsent:
		return JArr([]Json{JStr("absent")})
	case ValueBool:
		return JArr([]Json{JStr("bool"), JBool(v.Bool)})
	case ValueInt:
		return JArr([]Json{JStr("int"), JStr(v.Str)})
	case ValueDec:
		return JArr([]Json{JStr("dec"), JStr(v.Str)})
	case ValueF64:
		return JArr([]Json{JStr("f64"), JStr(fmt.Sprintf("%016x", v.F64Bits))})
	case ValueStr:
		return JArr([]Json{JStr("str"), JStr(v.Str)})
	case ValueBytes:
		return JArr([]Json{JStr("bytes"), JStr(base64.StdEncoding.EncodeToString(v.Bytes))})
	case ValueList:
		out := make([]Json, len(v.List))
		for i, x := range v.List {
			out[i] = EncodeValue(x)
		}
		return JArr([]Json{JStr("list"), JArr(out)})
	case ValueMap:
		m := make(map[string]Json, len(v.Map))
		for k, x := range v.Map {
			m[k] = EncodeValue(x)
		}
		return JArr([]Json{JStr("map"), JObj(m)})
	case ValueRef:
		key := make([]Json, len(v.RefKey))
		for i, x := range v.RefKey {
			key[i] = EncodeValue(x)
		}
		return JArr([]Json{JStr("ref"), JObj(map[string]Json{
			"key":  JArr(key),
			"kind": JStr(v.RefKind),
			"ns":   JStr(v.RefNs),
		})})
	default:
		panic(fmt.Sprintf("unknown Value tag %q", v.Tag))
	}
}

func (v Value) Encode() []byte {
	return ToCanonical(EncodeValue(v))
}

func DecodeValue(j Json, path string) (Value, error) {
	if j.Kind != JsonArr {
		return Value{}, decErr(ErrType, path, "value must be a tagged array")
	}
	if len(j.Arr) == 0 || j.Arr[0].Kind != JsonStr {
		return Value{}, decErr(ErrType, path, "value tag must be a string")
	}
	tag := j.Arr[0].Str
	arity := func(n int) error {
		if len(j.Arr) != n {
			return decErr(ErrType, path, fmt.Sprintf("%s takes %d element(s)", tag, n-1))
		}
		return nil
	}
	text := func() (string, error) {
		if j.Arr[1].Kind != JsonStr {
			return "", decErr(ErrType, path, fmt.Sprintf("%s payload must be a string", tag))
		}
		return j.Arr[1].Str, nil
	}
	switch tag {
	case "null":
		if err := arity(1); err != nil {
			return Value{}, err
		}
		return ValNull(), nil
	case "absent":
		if err := arity(1); err != nil {
			return Value{}, err
		}
		return ValAbsent(), nil
	case "bool":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		if j.Arr[1].Kind != JsonBool {
			return Value{}, decErr(ErrType, path, "bool payload must be a boolean")
		}
		return ValBool(j.Arr[1].Bool), nil
	case "int":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		s, err := text()
		if err != nil {
			return Value{}, err
		}
		if len(s) > MaxNumericChars {
			return Value{}, decErr(ErrRange, path, "integer too long")
		}
		if !ValidIntText(s) {
			return Value{}, decErr(ErrNonCanonical, path, fmt.Sprintf("non-canonical integer %q", s))
		}
		return ValInt(s), nil
	case "dec":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		s, err := text()
		if err != nil {
			return Value{}, err
		}
		if len(s) > MaxNumericChars {
			return Value{}, decErr(ErrRange, path, "decimal too long")
		}
		if !ValidDecText(s) {
			return Value{}, decErr(ErrNonCanonical, path, fmt.Sprintf("non-canonical decimal %q", s))
		}
		return ValDec(s), nil
	case "f64":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		s, err := text()
		if err != nil {
			return Value{}, err
		}
		if len(s) != 16 {
			return Value{}, decErr(ErrNonCanonical, path, "f64 must be 16 lowercase hex digits")
		}
		for i := 0; i < 16; i++ {
			c := s[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return Value{}, decErr(ErrNonCanonical, path, "f64 must be 16 lowercase hex digits")
			}
		}
		bits, _ := strconv.ParseUint(s, 16, 64)
		if math.IsNaN(math.Float64frombits(bits)) {
			return Value{}, decErr(ErrNaN, path, "NaN is not a portable value")
		}
		return ValF64Bits(bits), nil
	case "str":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		s, err := text()
		if err != nil {
			return Value{}, err
		}
		return ValStr(s), nil
	case "bytes":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		s, err := text()
		if err != nil {
			return Value{}, err
		}
		raw, err := decodeBase64Strict(s, path)
		if err != nil {
			return Value{}, err
		}
		return ValBytes(raw), nil
	case "list":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		if j.Arr[1].Kind != JsonArr {
			return Value{}, decErr(ErrType, path, "list payload must be an array")
		}
		out := make([]Value, len(j.Arr[1].Arr))
		for k, x := range j.Arr[1].Arr {
			v, err := DecodeValue(x, fmt.Sprintf("%s[%d]", path, k))
			if err != nil {
				return Value{}, err
			}
			out[k] = v
		}
		return ValList(out), nil
	case "map":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		if j.Arr[1].Kind != JsonObj {
			return Value{}, decErr(ErrType, path, "map payload must be an object")
		}
		out := make(map[string]Value, len(j.Arr[1].Obj))
		for k, x := range j.Arr[1].Obj {
			v, err := DecodeValue(x, fmt.Sprintf("%s.%s", path, k))
			if err != nil {
				return Value{}, err
			}
			out[k] = v
		}
		return ValMap(out), nil
	case "ref":
		if err := arity(2); err != nil {
			return Value{}, err
		}
		if j.Arr[1].Kind != JsonObj {
			return Value{}, decErr(ErrType, path, "ref payload must be an object")
		}
		m := j.Arr[1].Obj
		for k := range m {
			if k != "key" && k != "kind" && k != "ns" {
				return Value{}, decErr(ErrUnknownField, path, fmt.Sprintf("unknown ref field %s", k))
			}
		}
		getStr := func(k string) (string, error) {
			x, ok := m[k]
			if !ok {
				return "", decErr(ErrMissingField, path, fmt.Sprintf("ref.%s missing", k))
			}
			if x.Kind != JsonStr {
				return "", decErr(ErrType, path, fmt.Sprintf("ref.%s must be a string", k))
			}
			return x.Str, nil
		}
		ns, err := getStr("ns")
		if err != nil {
			return Value{}, err
		}
		kind, err := getStr("kind")
		if err != nil {
			return Value{}, err
		}
		keyVal, ok := m["key"]
		if !ok {
			return Value{}, decErr(ErrMissingField, path, "ref.key missing")
		}
		if keyVal.Kind != JsonArr {
			return Value{}, decErr(ErrType, path, "ref.key must be an array")
		}
		key := make([]Value, len(keyVal.Arr))
		for n, x := range keyVal.Arr {
			v, err := DecodeValue(x, fmt.Sprintf("%s.key[%d]", path, n))
			if err != nil {
				return Value{}, err
			}
			key[n] = v
		}
		return ValRef(ns, kind, key), nil
	default:
		return Value{}, decErr(ErrUnknownVariant, path, fmt.Sprintf("unknown value tag %q", tag))
	}
}

func DecodeValueBytes(b []byte) (Value, error) {
	j, err := Parse(b)
	if err != nil {
		return Value{}, err
	}
	return DecodeValue(j, "$")
}

// ---------------------------------------------------------------- primitives

func typeErr(path, want string, j Json) error {
	return decErr(ErrType, path, fmt.Sprintf("expected %s, got %s", want, j.kindName()))
}

func EncString(s string) Json { return JStr(s) }
func DecString(j Json, path string) (string, error) {
	if j.Kind != JsonStr {
		return "", typeErr(path, "string", j)
	}
	return j.Str, nil
}

func EncBool(b bool) Json { return JBool(b) }
func DecBool(j Json, path string) (bool, error) {
	if j.Kind != JsonBool {
		return false, typeErr(path, "boolean", j)
	}
	return j.Bool, nil
}

func EncU32(n uint32) Json { return JNum(strconv.FormatUint(uint64(n), 10)) }
func DecU32(j Json, path string) (uint32, error) {
	if j.Kind != JsonNum {
		return 0, typeErr(path, "u32 number", j)
	}
	s := j.Str
	if s == "" || (len(s) > 1 && s[0] == '0') {
		return 0, decErr(ErrType, path, fmt.Sprintf("u32 must be a plain non-negative integer, got %s", s))
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, decErr(ErrType, path, fmt.Sprintf("u32 must be a plain non-negative integer, got %s", s))
		}
	}
	n, err := strconv.ParseUint(s, 10, 32)
	if err != nil {
		return 0, decErr(ErrRange, path, fmt.Sprintf("%s exceeds u32", s))
	}
	return uint32(n), nil
}

func EncU64(n uint64) Json { return JStr(strconv.FormatUint(n, 10)) }
func DecU64(j Json, path string) (uint64, error) {
	if j.Kind != JsonStr {
		return 0, typeErr(path, "u64 decimal string", j)
	}
	if !ValidIntText(j.Str) {
		return 0, decErr(ErrNonCanonical, path, fmt.Sprintf("non-canonical u64 %q", j.Str))
	}
	n, err := strconv.ParseUint(j.Str, 10, 64)
	if err != nil {
		return 0, decErr(ErrRange, path, fmt.Sprintf("%s out of u64 range", j.Str))
	}
	return n, nil
}

func EncI64(n int64) Json { return JStr(strconv.FormatInt(n, 10)) }
func DecI64(j Json, path string) (int64, error) {
	if j.Kind != JsonStr {
		return 0, typeErr(path, "i64 decimal string", j)
	}
	if !ValidIntText(j.Str) {
		return 0, decErr(ErrNonCanonical, path, fmt.Sprintf("non-canonical i64 %q", j.Str))
	}
	n, err := strconv.ParseInt(j.Str, 10, 64)
	if err != nil {
		return 0, decErr(ErrRange, path, fmt.Sprintf("%s out of i64 range", j.Str))
	}
	return n, nil
}

func EncBytes(b []byte) Json { return JStr(base64.StdEncoding.EncodeToString(b)) }
func DecBytes(j Json, path string) ([]byte, error) {
	if j.Kind != JsonStr {
		return nil, typeErr(path, "base64 string", j)
	}
	return decodeBase64Strict(j.Str, path)
}

// ValidId checks [A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}.
func ValidId(s string) bool {
	if len(s) == 0 || len(s) > 200 {
		return false
	}
	c0 := s[0]
	if !((c0 >= 'A' && c0 <= 'Z') || (c0 >= 'a' && c0 <= 'z') || (c0 >= '0' && c0 <= '9')) {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == ':' || c == '/' || c == '@' || c == '+' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func EncId(s string) Json { return JStr(s) }
func DecId(j Json, path string) (string, error) {
	if j.Kind != JsonStr {
		return "", typeErr(path, "id string", j)
	}
	if !ValidId(j.Str) {
		return "", decErr(ErrInvalidId, path, fmt.Sprintf("invalid id %q", j.Str))
	}
	return j.Str, nil
}

// ValidDigest checks "sha256:" + 64 lowercase hex digits.
func ValidDigest(s string) bool {
	if len(s) != 7+64 || s[:7] != "sha256:" {
		return false
	}
	for i := 7; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// DigestOf computes the canonical sha256 digest string for b.
func DigestOf(b []byte) string {
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func EncDigest(s string) Json { return JStr(s) }
func DecDigest(j Json, path string) (string, error) {
	if j.Kind != JsonStr {
		return "", typeErr(path, "digest string", j)
	}
	if !ValidDigest(j.Str) {
		return "", decErr(ErrInvalidDigest, path, fmt.Sprintf("invalid digest %q", j.Str))
	}
	return j.Str, nil
}

func EncList[T any](xs []T, f func(T) Json) Json {
	out := make([]Json, len(xs))
	for i, x := range xs {
		out[i] = f(x)
	}
	return JArr(out)
}

func DecList[T any](j Json, path string, f func(Json, string) (T, error)) ([]T, error) {
	if j.Kind != JsonArr {
		return nil, typeErr(path, "array", j)
	}
	out := make([]T, len(j.Arr))
	for i, x := range j.Arr {
		v, err := f(x, fmt.Sprintf("%s[%d]", path, i))
		if err != nil {
			return nil, err
		}
		out[i] = v
	}
	return out, nil
}

func EncMap[T any](m map[string]T, f func(T) Json) Json {
	out := make(map[string]Json, len(m))
	for k, v := range m {
		out[k] = f(v)
	}
	return JObj(out)
}

func DecMap[T any](j Json, path string, f func(Json, string) (T, error)) (map[string]T, error) {
	if j.Kind != JsonObj {
		return nil, typeErr(path, "object", j)
	}
	out := make(map[string]T, len(j.Obj))
	for k, v := range j.Obj {
		dv, err := f(v, fmt.Sprintf("%s.%s", path, k))
		if err != nil {
			return nil, err
		}
		out[k] = dv
	}
	return out, nil
}

func Obj(j Json, path string) (map[string]Json, error) {
	if j.Kind != JsonObj {
		return nil, typeErr(path, "object", j)
	}
	return j.Obj, nil
}

func OnlyFields(m map[string]Json, allowed []string, path string) error {
	for k := range m {
		found := false
		for _, a := range allowed {
			if k == a {
				found = true
				break
			}
		}
		if !found {
			return decErr(ErrUnknownField, path, fmt.Sprintf("unknown field %q", k))
		}
	}
	return nil
}

func Req[T any](m map[string]Json, key, path string, f func(Json, string) (T, error)) (T, error) {
	var zero T
	v, ok := m[key]
	if !ok {
		return zero, decErr(ErrMissingField, path, fmt.Sprintf("missing field %q", key))
	}
	return f(v, path+"."+key)
}

func Opt[T any](m map[string]Json, key, path string, f func(Json, string) (T, error)) (*T, error) {
	v, ok := m[key]
	if !ok {
		return nil, nil
	}
	if v.Kind == JsonNull {
		return nil, decErr(ErrType, path, fmt.Sprintf("optional field %q must be omitted, not null", key))
	}
	dv, err := f(v, path+"."+key)
	if err != nil {
		return nil, err
	}
	return &dv, nil
}

func DecEnum[T ~string](j Json, path string, values []T, what string) (T, error) {
	if j.Kind != JsonStr {
		return "", typeErr(path, "enum string", j)
	}
	for _, v := range values {
		if string(v) == j.Str {
			return v, nil
		}
	}
	return "", decErr(ErrUnknownVariant, path, fmt.Sprintf("unknown %s %q", what, j.Str))
}

func Ptr[T any](v T) *T { return &v }
