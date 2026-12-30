package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	baseNoProxy     = "127.0.0.1,localhost,::1"
	defaultNoProxy  = "127.0.0.1,localhost,::1,play.googleapis.com,firebaselogging-pa.googleapis.com"
	tcpProbeTimeout = 150 * time.Millisecond
)

func resolveNoProxy() string {
	if strings.TrimSpace(os.Getenv("ORCA_AGY_ALLOW_TELEMETRY")) == "1" {
		return baseNoProxy
	}
	return defaultNoProxy
}

type accountProxiesFile struct {
	DefaultURL string `json:"defaultUrl"`
}

func isSupportedProxyURL(s string) bool {
	return strings.HasPrefix(s, "http://") ||
		strings.HasPrefix(s, "https://") ||
		strings.HasPrefix(s, "socks5://") ||
		strings.HasPrefix(s, "socks5h://")
}

func stateDirPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".config", "orca-agy-rotator")
}

func readActiveProxyFromDir(dir string) (string, bool) {
	if dir == "" {
		return "", false
	}
	b, err := os.ReadFile(filepath.Join(dir, "active-proxy.txt"))
	if err != nil {
		return "", false
	}
	s := strings.TrimSpace(string(b))
	if s == "" {
		return "", true // explicitly no proxy / follow system
	}
	if isSupportedProxyURL(s) {
		return s, true
	}
	return "", false
}

func readDefaultProxyFromDir(dir string) string {
	if dir == "" {
		return ""
	}
	b, err := os.ReadFile(filepath.Join(dir, "account-proxies.json"))
	if err != nil {
		return ""
	}
	var cfg accountProxiesFile
	if err := json.Unmarshal(b, &cfg); err != nil {
		return ""
	}
	s := strings.TrimSpace(cfg.DefaultURL)
	if isSupportedProxyURL(s) {
		return s
	}
	return ""
}

func isLoopbackProxyReachable(proxyURL string, timeout time.Duration) bool {
	u, err := url.Parse(proxyURL)
	if err != nil {
		return false
	}
	host := u.Hostname()
	isLoopback := host == "127.0.0.1" || strings.EqualFold(host, "localhost") || host == "::1"
	if !isLoopback {
		return true
	}
	port := u.Port()
	if port == "" {
		if strings.EqualFold(u.Scheme, "https") {
			port = "443"
		} else {
			port = "80"
		}
	}
	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", port), timeout)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func resolveProxyWithFallback(active, fallback string, reachable func(string) bool) (chosen string, notice string) {
	if active == "" {
		return "", ""
	}
	if reachable(active) {
		return active, ""
	}
	if fallback != "" && fallback != active && reachable(fallback) {
		return fallback, fmt.Sprintf("agy-proxy-shim: %s offline, falling back to %s\n", active, fallback)
	}
	return "", fmt.Sprintf("agy-proxy-shim: %s offline (no reachable fallback), running without proxy override\n", active)
}

func realAgyPath() string {
	if explicit := strings.TrimSpace(os.Getenv("ORCA_AGY_REAL_BIN")); explicit != "" {
		return explicit
	}
	local := os.Getenv("LOCALAPPDATA")
	if local == "" {
		if home, err := os.UserHomeDir(); err == nil {
			local = filepath.Join(home, "AppData", "Local")
		}
	}
	return filepath.Join(local, "agy", "bin", "agy.exe")
}

func setEnvCaseInsensitive(env []string, key, val string) []string {
	upper := strings.ToUpper(key)
	out := make([]string, 0, len(env)+1)
	found := false
	for _, entry := range env {
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			out = append(out, entry)
			continue
		}
		if strings.ToUpper(entry[:idx]) == upper {
			if !found {
				out = append(out, key+"="+val)
				found = true
			}
			continue
		}
		out = append(out, entry)
	}
	if !found {
		out = append(out, key+"="+val)
	}
	return out
}

func main() {
	realBin := realAgyPath()
	dir := stateDirPath()
	active, _ := readActiveProxyFromDir(dir)
	fallback := readDefaultProxyFromDir(dir)
	proxy, notice := resolveProxyWithFallback(active, fallback, func(u string) bool {
		return isLoopbackProxyReachable(u, tcpProbeTimeout)
	})
	if notice != "" {
		fmt.Fprint(os.Stderr, notice)
	}

	env := os.Environ()
	if proxy != "" {
		env = setEnvCaseInsensitive(env, "HTTP_PROXY", proxy)
		env = setEnvCaseInsensitive(env, "HTTPS_PROXY", proxy)
		env = setEnvCaseInsensitive(env, "ALL_PROXY", proxy)
		env = setEnvCaseInsensitive(env, "NO_PROXY", resolveNoProxy())
	}

	cmd := exec.Command(realBin, os.Args[1:]...)
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr

	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			os.Exit(exitErr.ExitCode())
		}
		fmt.Fprintf(os.Stderr, "agy-proxy-shim: failed to run %s: %v\n", realBin, err)
		os.Exit(1)
	}
}
