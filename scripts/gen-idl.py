#!/usr/bin/env python3
"""Assemble an Anchor IDL from `cargo test --features idl-build` output (Anchor CLI is not installed).
usage: gen-idl.py <package> <out.json>"""
import json, re, subprocess, sys
pkg, out = sys.argv[1], sys.argv[2]
txt = subprocess.run(
    ["cargo", "test", "-p", pkg, "--features", "idl-build", "--lib", "__anchor_private_print_idl", "--", "--show-output", "--test-threads=1"],
    cwd="chain", capture_output=True, text=True).stdout
def block(name):
    m = re.search(rf"--- IDL begin {name} ---\n(.*?)\n--- IDL end {name} ---", txt, re.S)
    return json.loads(m.group(1)) if m else None
idl = block("program")
idl["address"] = block("address") if isinstance(block("address"), str) else (block("address") or idl.get("address"))
errs = block("errors")
if errs: idl["errors"] = errs
json.dump(idl, open(out, "w"), indent=2)
print("instructions:", [i["name"] for i in idl["instructions"]])
