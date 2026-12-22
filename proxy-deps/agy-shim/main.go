package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const defaultNoProxy = "127.0.0.1,localhost,::1"

func readActiveProxy() (string, bool) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", false
	}
	p := filepath.Join(home, ".config", "orca-agy-rotator", "active-proxy.txt")
	b, err := os.ReadFile(p)
	if err != nil {
		return "", false
	}
	s := strings.TrimSpace(string(b))
	if s == "" {
		return "", true // explicitly no proxy / follow system
	}
	if strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://") || strings.HasPrefix(s, "socks5://") || strings.HasPrefix(s, "socks5h://") {
		return s, true
	}
	return "", false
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
	proxy, _ := readActiveProxy()

	env := os.Environ()
	if proxy != "" {
		env = setEnvCaseInsensitive(env, "HTTP_PROXY", proxy)
		env = setEnvCaseInsensitive(env, "HTTPS_PROXY", proxy)
		env = setEnvCaseInsensitive(env, "ALL_PROXY", proxy)
		env = setEnvCaseInsensitive(env, "NO_PROXY", defaultNoProxy)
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
