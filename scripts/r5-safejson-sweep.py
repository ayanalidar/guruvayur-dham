#!/usr/bin/env python3
"""R5 sweep: replace `safeParse(await req.json())` with `safeParse(await safeJsonBody(req))`
in every src/app/api route that lacks a safe parse, and add the import."""
import re, pathlib, sys

root = pathlib.Path("/home/z/my-project/src/app/api")
changed = []
for f in root.rglob("route.ts"):
    src = f.read_text()
    if "safeParse(await req.json())" not in src:
        continue
    new = src.replace("safeParse(await req.json())", "safeParse(await safeJsonBody(req))")
    # add import if missing
    if "safeJsonBody" in new and not re.search(r"import\s*\{[^}]*safeJsonBody[^}]*\}\s*from\s*\"@/lib/api-safe\"", new):
        # insert after the last existing import line
        imports = list(re.finditer(r'^import .*?;$', new, re.M))
        if imports:
            last = imports[-1]
            new = new[:last.end()] + f'\nimport {{ safeJsonBody }} from "@/lib/api-safe";' + new[last.end():]
        else:
            new = 'import { safeJsonBody } from "@/lib/api-safe";\n' + new
    if new != src:
        f.write_text(new)
        changed.append(str(f.relative_to(root)))

print(f"{len(changed)} files patched:")
for c in changed:
    print(" -", c)
