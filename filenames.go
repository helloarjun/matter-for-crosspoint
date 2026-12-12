package main

import (
	"math/big"
	"strings"
	"unicode"
	"unicode/utf8"
)

// CrossPoint 0.2 uses the catalog ID for both the filename and the /books/ URL.
// Encode the case-sensitive Matter key as a single FAT-safe, reversible suffix.
// The leading 1 preserves leading zero digits. Even a 64-character ID fits.
const matterDigits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
const nameSeparator = " - "

// CrossPoint keys bookmarks by filename and spine position. Tilde cannot occur
// in a generated title. Keep the base36 suffix readable by older sync tools.
const layoutSeparator = "~g2" + nameSeparator
const maxStem = 100 - len(".epub")

func downloadStem(title, id string) string {
	if !validID.MatchString(id) {
		return "Article"
	}
	number := big.NewInt(1)
	var digit big.Int
	for _, ch := range strings.TrimPrefix(id, "itm_") {
		idx := strings.IndexRune(matterDigits, ch)
		if idx < 0 {
			return "Article"
		}
		number.Lsh(number, 6)
		number.Or(number, digit.SetInt64(int64(idx)))
	}
	suffix := layoutSeparator + number.Text(36)
	var label strings.Builder
	space := false
	for _, ch := range title {
		// Avoid URL delimiters, template braces, dot segments and FAT punctuation.
		if !(unicode.IsLetter(ch) || unicode.IsMark(ch) || unicode.IsNumber(ch) || strings.ContainsRune("'-_(),&+!@“”‘’–—", ch)) {
			space = label.Len() > 0
			continue
		}
		next := label.Len() + utf8.RuneLen(ch)
		if space {
			next++
		}
		if next > maxStem-len(suffix) {
			break
		}
		if space {
			label.WriteByte(' ')
			space = false
		}
		label.WriteRune(ch)
	}
	if label.Len() == 0 {
		label.WriteString("Article")
	}
	return label.String() + suffix
}

func resolveBookID(key string) string {
	if validID.MatchString(key) {
		return key
	}
	pos := strings.LastIndex(key, nameSeparator)
	if pos < 1 || len(key) > maxStem || strings.ContainsAny(key, "/\\") {
		return ""
	}
	code := key[pos+len(nameSeparator):]
	var n big.Int
	if _, ok := n.SetString(code, 36); !ok || n.Sign() <= 0 || n.Text(36) != code {
		return ""
	}
	var out [64]byte
	at := len(out)
	for n.BitLen() > 1 && at > 0 {
		at--
		out[at] = matterDigits[n.Uint64()&63]
		n.Rsh(&n, 6)
	}
	if n.BitLen() != 1 || at == len(out) {
		return ""
	}
	return "itm_" + string(out[at:])
}
