package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"golang.org/x/term"
)

//go:embed matter.crosspoint-plugin/manifest.json matter.crosspoint-plugin/device.json matter.crosspoint-plugin/plugin.js matter.crosspoint-plugin/README.md matter.crosspoint-plugin/DETAILS.md
var payload embed.FS

type linkConfig struct {
	Server string `json:"server"`
	Key    string `json:"reader_key"`
}

func privateIPv4(s string) bool {
	a, err := netip.ParseAddr(s)
	return err == nil && a.Is4() && a.IsPrivate()
}
func lanAddress(preferred string) (string, error) {
	if preferred != "" {
		if privateIPv4(preferred) {
			return preferred, nil
		}
		return "", errors.New("Choose a private IPv4 address on the reader’s Wi-Fi network.")
	}
	// Dialing UDP chooses a route without sending a packet.
	conn, err := net.Dial("udp4", "192.0.2.1:9")
	if err == nil {
		ip := conn.LocalAddr().(*net.UDPAddr).IP.String()
		conn.Close()
		if privateIPv4(ip) {
			return ip, nil
		}
	}
	interfaces, _ := net.Interfaces()
	for _, nic := range interfaces {
		if nic.Flags&net.FlagUp == 0 || nic.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := nic.Addrs()
		for _, addr := range addrs {
			host, _, _ := net.ParseCIDR(addr.String())
			if privateIPv4(host.String()) {
				return host.String(), nil
			}
		}
	}
	return "", errors.New("Join the same private Wi-Fi network as your reader, then reopen the companion.")
}

// A complete config becomes visible in one rename, including on a retry after a failed write.
func save(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".matter-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
func prepare(root, server string) (linkConfig, string, bool, error) {
	folder := filepath.Join(root, "Card Setup", "matter")
	path := filepath.Join(folder, "config.json")
	c := linkConfig{Server: server}
	if err := os.MkdirAll(folder, 0700); err != nil {
		return c, folder, false, err
	}
	data, err := os.ReadFile(path)
	first := os.IsNotExist(err)
	if !first && err != nil {
		return c, folder, false, err
	}
	changed := first
	if first {
		key := make([]byte, 32)
		if _, err = rand.Read(key); err != nil {
			return c, folder, false, err
		}
		c.Key = base64.RawURLEncoding.EncodeToString(key)
	} else {
		var prior linkConfig
		if json.Unmarshal(data, &prior) != nil {
			return c, folder, false, errors.New("The local pairing file is damaged. Rename the Card Setup folder and start again to pair a new key.")
		}
		key, err := base64.RawURLEncoding.DecodeString(prior.Key)
		if err != nil || len(key) != 32 {
			return c, folder, false, errors.New("The local pairing key is damaged. Rename the Card Setup folder and start again to pair a new key.")
		}
		c.Key = prior.Key
		changed = c.Server != prior.Server
	}
	entries, err := payload.ReadDir("matter.crosspoint-plugin")
	if err != nil {
		return c, folder, false, err
	}
	for _, entry := range entries {
		content, err := payload.ReadFile("matter.crosspoint-plugin/" + entry.Name())
		if err != nil {
			return c, folder, false, err
		}
		if err = save(filepath.Join(folder, entry.Name()), content); err != nil {
			return c, folder, false, err
		}
	}
	if changed {
		data, _ = json.MarshalIndent(c, "", "  ")
		if err = save(path, data); err != nil {
			return c, folder, false, err
		}
	}
	serverMeta, _ := json.Marshal(struct {
		Server string `json:"server"`
	}{Server: c.Server})
	if err = save(filepath.Join(folder, "server.json"), serverMeta); err != nil {
		return c, folder, false, err
	}
	return c, folder, changed, nil
}
func reveal(folder string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", folder)
	case "windows":
		cmd = exec.Command("explorer.exe", folder)
	default:
		cmd = exec.Command("xdg-open", folder)
	}
	_ = cmd.Run()
}
func run() error {
	ip := flag.String("ip", "", "private IPv4 address of the computer on the reader's network")
	pair := flag.Bool("pair", false, "show the pairing folder and web pairing code again")
	flag.Parse()
	addr, err := lanAddress(*ip)
	if err != nil {
		return err
	}
	bind := net.JoinHostPort(addr, "8484")
	// Bind first so two instances cannot both create the first pairing key.
	listener, err := net.Listen("tcp4", bind)
	if err != nil {
		return fmt.Errorf("Could not listen on %s. Close another copy of the companion or check the network address.", bind)
	}
	defer listener.Close()
	fmt.Println("Matter for CrossPoint")
	token := strings.TrimSpace(os.Getenv("MATTER_API_TOKEN"))
	if token == "" {
		fmt.Println("Copy your Matter Pro API token from https://web.getmatter.com/settings")
		fmt.Println("Generating a new token replaces the one used by other Matter integrations.")
		fmt.Print("Paste your token and press Enter (typing is hidden): ")
		raw, err := term.ReadPassword(int(os.Stdin.Fd()))
		fmt.Println()
		if err != nil {
			return errors.New("Open the companion in a terminal, or set MATTER_API_TOKEN before starting it.")
		}
		token = strings.TrimSpace(string(raw))
	}
	if !strings.HasPrefix(token, "mat_") || strings.ContainsAny(token, " \t\r\n") {
		return errors.New("Enter the API token that starts with mat_ in Matter settings.")
	}
	api := newClient(token)
	var account struct {
		ID string `json:"id"`
	}
	if err = api.get(context.Background(), "/me", nil, &account); err != nil {
		return err
	}
	if account.ID == "" {
		return errors.New("Matter returned an incomplete account response. Check your connection and retry.")
	}
	root, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	accountDir := fmt.Sprintf("%x", sha256.Sum256([]byte(account.ID)))[:16]
	cert, err := localCertificate(addr)
	if err != nil {
		return err
	}
	conf, folder, changed, err := prepare(filepath.Join(root, "Matter for CrossPoint", accountDir), "https://"+bind)
	if err != nil {
		return err
	}
	if changed || *pair {
		fmt.Printf("\nFor a new SD install, copy the matter folder into /plugins. For an existing install, use the pairing code below.\n%s\n", folder)
		fmt.Printf("Already installed the plugin? Paste this pairing code into the Matter card on the reader’s web settings page:\n%s#%s\n", conf.Server, conf.Key)
		go reveal(filepath.Dir(folder))
	}
	fmt.Printf("\nReady on %s. On the reader, open Home > Plugins > Matter.\n", addr)
	fmt.Println("Keep this window open while downloading. Press Ctrl+C to stop.")
	srv := http.Server{Handler: newBridge(conf.Key, api, os.Stderr), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 90 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 * 1024}
	srv.TLSConfig = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12, CurvePreferences: []tls.CurveID{tls.CurveP256}}
	return srv.ServeTLS(listener, "", "")
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if term.IsTerminal(int(os.Stdin.Fd())) {
			fmt.Fprintln(os.Stderr, "Press Enter to close.")
			_, _ = io.CopyN(io.Discard, os.Stdin, 1)
		}
		os.Exit(1)
	}
}
