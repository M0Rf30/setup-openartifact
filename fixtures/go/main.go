// SPDX-FileCopyrightText: The OpenArtifact Authors
//
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"fmt"

	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

func main() {
	cmd := &cobra.Command{Use: "fixture", RunE: func(*cobra.Command, []string) error {
		out, err := yaml.Marshal(map[string]string{"ok": "true"})
		fmt.Print(string(out))
		return err
	}}
	_ = cmd.Execute()
}
