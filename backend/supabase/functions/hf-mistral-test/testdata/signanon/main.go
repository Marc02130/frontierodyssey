// Signs a token the same way supabase CLI v2.22.12 mints the public anon key:
// pkg/config/config.go CustomClaims.NewToken and SignedString.
// The secret is read from TEST_JWT_SECRET. This program prints only the token.
package main

import (
	"fmt"
	"os"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// CustomClaims matches supabase/cli v2.22.12 pkg/config/config.go.
type CustomClaims struct {
	Issuer string `json:"iss,omitempty"`
	Ref    string `json:"ref,omitempty"`
	Role   string `json:"role"`
	jwt.RegisteredClaims
}

const defaultJwtExpiry = 1983812996

func (c CustomClaims) NewToken() *jwt.Token {
	if c.ExpiresAt == nil {
		c.ExpiresAt = jwt.NewNumericDate(time.Unix(defaultJwtExpiry, 0))
	}
	if len(c.Issuer) == 0 {
		c.Issuer = "supabase-demo"
	}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, c)
}

func main() {
	secret := os.Getenv("TEST_JWT_SECRET")
	role := os.Getenv("TEST_JWT_ROLE")
	if secret == "" || role == "" {
		fmt.Fprintln(os.Stderr, "TEST_JWT_SECRET and TEST_JWT_ROLE are required")
		os.Exit(2)
	}
	signed, err := (CustomClaims{Role: role}).NewToken().SignedString([]byte(secret))
	if err != nil {
		fmt.Fprintln(os.Stderr, err.Error())
		os.Exit(1)
	}
	fmt.Print(signed)
}
