"""Refresh the fixed Web timing map from successful main CI attempts.

Run from the repository root with an authenticated GitHub CLI.
    python3 apps/web/test/jones/regenerateWebShardWeights.py 46517192441 46599598901 > /tmp/webShardWeights.json

Review the file counts, timing changes and held-out distribution before replacing
webShardWeights.json. Prefer recent main runs before their source archives expire.
For downloaded ZIPs, pass --archives with the directory of <artifact-id>.zip files.
"""

import argparse
import hashlib
import io
import json
import math
from pathlib import Path, PurePosixPath
import re
import statistics
import subprocess
from urllib.request import urlopen
import zipfile


REPO = "Jones-Systems/Jones-Code"
API = f"repos/{REPO}/actions"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def github_json(endpoint):
    with urlopen(f"https://api.github.com/{endpoint}", timeout=30) as response:
        return json.load(response)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def source_run(run, archives, samples):
    endpoint = f"{API}/runs/{run}"
    info = github_json(f"{endpoint}/attempts/1")
    commit = info["head_sha"]
    require(
        info["id"] == run
        and info["run_attempt"] == 1
        and info["event"] == "push"
        and info["head_branch"] == "main"
        and info["head_repository"]["full_name"] == REPO
        and info["path"] == ".github/workflows/ci.yml"
        and info["conclusion"] == "success",
        f"Run {run} is not a successful first attempt of the main CI workflow",
    )
    artifacts = github_json(f"{endpoint}/artifacts?per_page=100")
    require(
        len(artifacts["artifacts"]) == artifacts["total_count"],
        f"Incomplete artifact list for {run}",
    )
    web = [a for a in artifacts["artifacts"] if a["name"].startswith("test-cases-test_web-a1-")]
    web.sort(key=lambda a: a["name"])
    require(
        [a["name"] for a in web] == [f"test-cases-test_web-a1-s{i}" for i in range(6)],
        f"Expected six distinct Web case archives for run {run}",
    )
    seen = set()
    proofs = []
    cases = 0
    for index, artifact in enumerate(web, start=1):
        artifact_id = artifact["id"]
        binding = artifact["workflow_run"]
        require(
            (binding["id"], binding["head_sha"], binding["head_branch"]) == (run, commit, "main"),
            f"Wrong run binding for artifact {artifact_id}",
        )
        data = (
            (archives / f"{artifact_id}.zip").read_bytes()
            if archives
            else subprocess.check_output(["gh", "api", f"{API}/artifacts/{artifact_id}/zip"])
        )
        zip_digest = sha256(data)
        require(artifact["digest"] == f"sha256:{zip_digest}", f"ZIP digest mismatch for {artifact_id}")
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            require(
                sorted(archive.namelist()) == ["test-receipt.json", "test-results.json"],
                f"Unexpected archive members for {artifact_id}",
            )
            receipt = json.loads(archive.read("test-receipt.json"))
            report_bytes = archive.read("test-results.json")
        report_digest = sha256(report_bytes)
        report = json.loads(report_bytes)
        expected_receipt = {
            "schema": "jones.ci-test-receipt/v1",
            "repository": REPO,
            "commit": commit,
            "eventCommit": commit,
            "run": str(run),
            "attempt": "1",
            "job": "test_web",
            "outcome": "success",
            "reportSha256": report_digest,
            "totalTests": report["numTotalTests"],
        }
        require(
            all(receipt.get(k) == v for k, v in expected_receipt.items())
            and f"--shard {index}/6 " in receipt["command"]
            and report["success"] is True
            and report["numFailedTests"] == 0
            and report["numTotalTests"]
            == sum(len(result["assertionResults"]) for result in report["testResults"]),
            f"Wrong or unsuccessful case receipt for {artifact_id}",
        )
        for result in report["testResults"]:
            absolute = result["name"]
            _, web_root, path = absolute.rpartition("/apps/web/")
            require(
                web_root
                and absolute.startswith("/")
                and "\\" not in absolute
                and str(PurePosixPath(absolute)) == absolute
                and ".." not in PurePosixPath(absolute).parts
                and re.fullmatch(r"src/.+\.test\.tsx?", path)
                and path not in seen,
                f"Invalid or duplicate Web path {absolute!r} in run {run}",
            )
            seconds = (result["endTime"] - result["startTime"]) / 1000
            require(math.isfinite(seconds) and seconds > 0, f"Invalid elapsed time for {path}")
            seen.add(path)
            samples.setdefault(path, []).append(seconds)
        cases += report["numTotalTests"]
        proofs.append({"id": artifact_id, "zipSha256": zip_digest, "reportSha256": report_digest})
    return {
        "run": run,
        "attempt": 1,
        "commit": commit,
        "files": len(seen),
        "cases": cases,
        "shards": proofs,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runs", type=int, nargs="+")
    parser.add_argument("--archives", type=Path)
    args = parser.parse_args()
    require(len(set(args.runs)) == len(args.runs), "Each training run must be distinct")
    samples = {}
    sources = [source_run(run, args.archives, samples) for run in sorted(args.runs)]
    seconds = {path: sum(times) / len(times) for path, times in sorted(samples.items())}
    project_seconds = {"browser": [], "unit": []}
    for path, elapsed in seconds.items():
        project = "browser" if re.search(r"\.browser\.test\.tsx?$", path) else "unit"
        project_seconds[project].append(elapsed)
    medians = {project: statistics.median(times) for project, times in project_seconds.items()}
    print(json.dumps({"sources": sources, "medianSeconds": medians, "seconds": seconds}, indent=2))


if __name__ == "__main__":
    main()
