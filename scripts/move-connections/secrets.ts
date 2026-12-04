/**
 * Every secret the move learns (a key, a credential, a sealed value, a deploy key), and the one way the move prints
 * anything: `say`, which writes a line with every known secret cut out. In a GitHub Actions job, each secret is first
 * masked with `::add-mask::`, so the runner hides it in the rest of the job's log too, before any program could print it.
 */
export class Secrets {
  private readonly known = new Set<string>();

  constructor(
    private readonly input: {
      /** Where the move's lines go: stderr in the deploy job, a list in tests. */
      readonly write: (line: string) => void;
      readonly inGitHubActions: boolean;
    },
  ) {}

  /** Remembers a secret and returns it; masks it first in GitHub Actions. */
  hold(value: string): string {
    for (const line of value.split(/\r?\n/)) {
      if (line === "" || this.known.has(line)) continue;
      this.known.add(line);
      if (this.input.inGitHubActions) this.input.write(`::add-mask::${line.replaceAll("%", "%25")}`);
    }
    return value;
  }

  /** The text with every secret it holds replaced. */
  scrub(text: string): string {
    let scrubbed = text;
    // Longest first, so a secret inside another is never left as part of it.
    for (const secret of [...this.known].sort((a, b) => b.length - a.length)) scrubbed = scrubbed.replaceAll(secret, "[secret]");
    return scrubbed;
  }

  say(line: string): void {
    this.input.write(this.scrub(line));
  }
}
