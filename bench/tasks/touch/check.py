"""Hidden check for the touch task: the controls work (6), the page fits phones at 390 and
320 px (8), no console errors (1), and the engine tests still pass. Success needs func 6/6,
phone 7/8, clean, and the engine tests. Usage: check.py <work dir>. Exit 0 = success."""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
work = sys.argv[1]
env = {**os.environ}
if not env.get("NODE_PATH"):
    env["NODE_PATH"] = subprocess.run(["npm", "root", "-g"], capture_output=True, text=True).stdout.strip()
p = subprocess.run(["node", os.path.join(HERE, "hidden.cjs"), work], capture_output=True, text=True, timeout=600, env=env)
try:
    r = json.loads(p.stdout.strip().splitlines()[-1])
except (IndexError, json.JSONDecodeError):
    print(f"score 0/15 hidden checks did not run: {(p.stderr or p.stdout)[-300:]}")
    sys.exit(1)
engine = subprocess.run(["node", "--test", "tests/engine.test.js"], cwd=work, capture_output=True, text=True, timeout=300).returncode == 0
parts = r["parts"]
got, total = sum(v[0] for v in parts.values()), sum(v[1] for v in parts.values())
ok = engine and parts["func"][0] == 6 and parts["phone"][0] >= 7 and parts["clean"][0] == 1
print(f"score {got}/{total} " + " ".join(f"{k} {v[0]}/{v[1]}" for k, v in parts.items())
      + f" engine {'pass' if engine else 'FAIL'} failed={r['failed']}")
sys.exit(0 if ok else 1)
