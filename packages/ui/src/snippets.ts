// SPDX-License-Identifier: AGPL-3.0-or-later
// Copy-paste integration snippets for a heartbeat ping URL.

export type SnippetKey = "curl" | "crontab" | "wrap" | "python" | "node" | "github";
export const SNIPPET_TABS: [SnippetKey, string][] = [["curl", "curl"], ["crontab", "crontab"], ["wrap", "CLI wrapper"], ["python", "Python"], ["node", "Node.js"], ["github", "GitHub Actions"]];

export function snippet(key: SnippetKey, url: string, schedule = "0 * * * *"): string {
  switch (key) {
    case "curl":
      return `# success\ncurl -fsS -m 10 --retry 3 ${url}\n\n# optional: mark the start (measures duration, catches hangs)\ncurl -fsS -m 10 ${url}/start\n\n# report a failure, or an exit code (0 = success)\ncurl -fsS -m 10 ${url}/fail\ncurl -fsS -m 10 ${url}/$?`;
    case "crontab":
      return `${schedule} /path/to/job.sh && curl -fsS -m 10 --retry 3 ${url} >/dev/null\n\n# or report success *and* failure, with the exit code:\n${schedule} /path/to/job.sh; curl -fsS -m 10 --retry 3 ${url}/$? >/dev/null`;
    case "wrap":
      return `# Sends /start, runs the command, then reports its exit code\n# and the last lines of output. Exits with the command's code.\nnpx cronlatch run --url ${url} -- /path/to/job.sh`;
    case "python":
      return `# pip install cronlatch   (stdlib only, no dependencies)\nfrom cronlatch import monitor\n\nwith monitor("${url}"):\n    do_the_work()   # start, success or fail (with the exception) are sent for you`;
    case "node":
      return `// npm i cronlatch\nimport { monitor } from "cronlatch";\n\nawait monitor("${url}", async () => {\n  await doTheWork(); // start, success or fail are sent for you\n});`;
    case "github":
      return `# .github/workflows/nightly.yml (last step)\n- name: Report to cronlatch\n  if: always()\n  run: curl -fsS -m 10 --retry 3 "${url}/\${{ job.status == 'success' && '0' || '1' }}"`;
  }
}
