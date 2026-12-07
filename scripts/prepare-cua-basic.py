"""Copy Cua Basic with an explicit WebKit HTML drag compatibility patch.

The task instructions, variants and evaluators are preserved byte for byte.
Results using this copy must disclose the fixture patch; they are not results
on the unmodified upstream fixture.
"""
import argparse
import hashlib
import json
from pathlib import Path
import shutil

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("source", type=Path)
parser.add_argument("destination", type=Path)
args = parser.parse_args()
source = args.source / "drag-drop/gui/index.html"
original = source.read_text()
needle = "draggedElement = this;"
if original.count(needle) != 1:
    parser.error("Unexpected upstream drag fixture; inspect it before patching")
patched = original.replace(needle, needle + "\n        e.dataTransfer.setData('text/plain', this.getAttribute('data-item'));\n        e.dataTransfer.effectAllowed = 'move';")
patched = patched.replace("e.preventDefault();\n        this.classList.add", "e.preventDefault();\n        e.dataTransfer.dropEffect = 'move';\n        this.classList.add", 1)
shutil.copytree(args.source, args.destination)
(args.destination / "drag-drop/gui/index.html").write_text(patched)
manifest = {
    "fixturePatch": "webkit-html5-drag-payload-v1",
    "source": str(args.source.resolve()),
    "originalSha256": hashlib.sha256(original.encode()).hexdigest(),
    "patchedSha256": hashlib.sha256(patched.encode()).hexdigest(),
    "unchangedInstructionsAndEvaluators": True,
    "note": "Explicit text payload and move effect for WebKit native HTML5 drag. Original fixture emits dragstart with empty transfer types and no dragover/drop. Disclose this fixture change in benchmark results.",
}
for path in args.source.rglob("main.py"):
    if path.read_bytes() != (args.destination / path.relative_to(args.source)).read_bytes():
        raise RuntimeError("An evaluator changed")
(args.destination / "fixture-provenance.json").write_text(json.dumps(manifest, indent=2))
print(args.destination)
