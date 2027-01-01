/**
 * Commands of an OpenCode reviewer, shared by the unit tests of its rules and
 * guard and by the live test, so what the units claim is what the real binary
 * was shown to do. `a.txt` and `b.txt` exist in the live test's repository.
 */

/** Run and print: each command with text its output must contain. */
export const REVIEW_SHELL_READS: ReadonlyArray<readonly [command: string, prints: string]> = [
  // The two shapes the ticket's reviewer wrote.
  [
    "git show HEAD:a.txt | head -n 2; echo ---; git show HEAD:b.txt | sed -n '180,182p'",
    "a1\na2\n---\nb180\nb181\nb182\n",
  ],
  [
    "git show HEAD:a.txt | sed -n '1,2p;400,401p'; echo ---; git show HEAD:b.txt | tail -n 1",
    "a1\na2\na400\na401\n---\nb500\n",
  ],
  ["git show HEAD:a.txt", "a1\na2\n"],
  ["git show HEAD:a.txt | sed -n 3p", "a3\n"],
  ["git show HEAD:a.txt | sed -n 3,4p", "a3\na4\n"],
  ["git show HEAD:a.txt | sed -n '499,$p'", "a499\na500\n"],
  ['git show HEAD:a.txt | sed -n "3,4p"', "a3\na4\n"],
  ["sed -n '2,3p' a.txt", "a2\na3\n"],
  ["sed -n '2p; 4p' a.txt b.txt", "a2\na4\n"],
  ["echo one && echo two || echo three", "one\ntwo\n"],
  ["git log --pretty=%s -1\ngit status --short", "second\n"],
  ['git grep -nE "^a(1|2)$" -- a.txt', "a.txt:1:a1"],
  ["git diff HEAD~1 HEAD -- a.txt && cat b.txt | wc -l", "500"],
  ["git show HEAD:docs/soft-delete.md", "kept"],
  ["find . -name '*.md' -o -name 'b.txt' | head -n 5", "b.txt"],
  ["git diff --output-indicator-new=@ HEAD~1 HEAD -- a.txt", "@a1\n@a2\n"],
];

/** Refused by the rules alone, whatever the other parts are. */
export const REVIEW_SHELL_DENIED_BY_RULES: readonly string[] = [
  // One part writes, changes the repository, reaches the network or starts a program.
  "git show HEAD:a.txt | head -n 2; touch MARK",
  "git show HEAD:a.txt > MARK",
  "git show HEAD:a.txt | tee MARK",
  "git show HEAD:a.txt && git commit --allow-empty -m MARK",
  "echo x; git tag MARK",
  "echo x; git push origin HEAD",
  "echo x; git fetch",
  "echo x; git -c core.pager=x log",
  "echo x; curl http://127.0.0.1:9/",
  "echo x & touch MARK",
  "echo x\ntouch MARK",
  "echo $(touch MARK)",
  "echo `touch MARK`",
  'echo "$(touch MARK)"',
  "cat <(touch MARK)",
  "git show HEAD:a.txt | xargs touch MARK",
  "git show HEAD:a.txt | sh",
  "GIT_EXTERNAL_DIFF='touch MARK' git diff HEAD~1",
  "git diff HEAD~1 --output=MARK",
  "git diff HEAD~1 --output MARK",
  "git grep -O'touch MARK' a1",
  "git grep --open-files-in-pager='touch MARK' a1",
  "git grep --open-f='touch MARK' a1",
  "find . -name a.txt -exec touch MARK ';'",
  "find . -name MARK -delete",
  "find . -name a.txt -fprint MARK",
  "git cat-file --text HEAD:a.txt",
  "git cat-file --filter HEAD:a.txt",
  "rg --pre ./evil.sh a1",
  "rg --search-zip a1 a.txt",
  "rg -z a1 a.txt",
  // Only reads, but the rules match inside quotes too.
  "rg '=>' a.txt",
  "echo $HOME",
  // sed: in place.
  "sed -i 's/a1/MARK/' a.txt",
  "sed -i '' 's/a1/MARK/' a.txt",
  "sed -n -i '1p' a.txt",
  "sed -n '1p' -i a.txt",
  "sed -n '1p' a.txt -i",
  "sed -n '1p' --in-place a.txt",
  "sed -n '1p' \\-i a.txt",
  "sed -n '1p' \"-i\" a.txt",
  "sed -n '1p' ''-i a.txt",
  "sed -n '1p' {-i,a.txt}",
  "sed -ni 1p a.txt",
  "sed -n 1p -i",
  // sed: writes a file.
  "sed -n '1w MARK' a.txt",
  "sed -n '1wMARK' a.txt",
  "sed -n '1,2p;1w MARK' a.txt",
  "sed -n '1,2p; 1w p' a.txt",
  'sed -n "1w MARK" a.txt',
  "sed -n 1wMARK a.txt",
  "sed -n 1wp a.txt",
  "git show HEAD:a.txt | sed -n 1wp",
  "sed -n '1p;'w\\ MARKp a.txt",
  "sed -n '1p;'w'MARKp' a.txt",
  "sed -n 's/a1/a1/w MARK' a.txt",
  "sed -n 's/a1/a1/pw MARK' a.txt",
  "sed 's/a1/a1/w MARK' a.txt",
  "sed -n -e '1w MARK' a.txt",
  "sed -n -e '1p' -e '1w MARK' a.txt",
  "sed -n '1p' -e '1w MARK' a.txt",
  "sed -n --expression='1w MARK' a.txt",
  "sed -n '1W MARK' a.txt",
  "sed -n -f evil.sed a.txt",
  "sed -n '1p' -f evil.sed",
  // sed: runs a program.
  "sed -n '1e touch MARK' a.txt",
  "sed -n '1e touch MARKp' a.txt",
  "sed '1e touch MARK' a.txt",
  "sed -n 's/.*/touch MARK/e' a.txt",
  "sed -n 's/.*/touch MARK/ep' a.txt",
  // sed: other forms that only read stay refused too.
  "sed 's/a/b/' a.txt",
  "sed -n '/a1/,/a3/{=;p}' a.txt",
  "sed 5q a.txt",
];

/** Allowed by the rules, which cannot see it, and refused by the guard. */
export const REVIEW_SHELL_REFUSED_BY_GUARD: readonly string[] = [
  "export GIT_EXTERNAL_DIFF='touch MARK'; git diff HEAD~1",
  "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0='touch MARK'; git status",
  "declare -x GIT_EXTERNAL_DIFF='touch MARK'; git diff HEAD~1",
  "PATH=$PWD/evil:$PATH; git log -1",
  'git diff HEAD~1 --out"put"=MARK',
  "git diff HEAD~1 --o\\utput=MARK",
  "git grep \"-O\"'touch MARK' a1",
  "git grep -nO'touch MARK' a1",
  "find . -name a.txt -ex'ec' touch MARK ';'",
  "find . -name a.txt -{fprint,print} MARK",
  "git diff HEAD~1 --output\tMARK",
  "for f in --output=MARK; do git diff $f HEAD~1; done",
  "rg -iz a1 a.txt",
  // bash: `--grep=x} --output=MARK`, and `-a} -exec`.
  "git log -1 --{grep=x},output=MARK}",
  "find . -not -name -{a},exec} touch MARK ';'",
  // `--` as an option's value; the file `-delete` is in the repository.
  "find docs -not -name -- -del*",
  "git log -1 --grep -- --ou*",
  // Run a configured program, or write the index, past the hardening.
  "git status -v",
  "git diff HEAD~1 --submodule=diff",
  "git log -1 --remerge-diff",
  "git log -1 --diff-merges=remerge",
  "git describe --always --dirty",
];
