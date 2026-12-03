'use strict';
// Incremental reader for the CLIs' own JSONL logs (Claude transcripts, Codex rollouts).
const fs = require('fs');

/**
 * Reads a growing JSONL file from where the last call stopped (the CLI's transcript can be
 * large). Returns the complete new lines, parsed.
 */
class JsonlTail {
  constructor(file) { this.file = file; this.offset = 0; this.rest = ''; }
  async read() {
    let fh;
    try { fh = await fs.promises.open(this.file, 'r'); } catch { return []; }
    try {
      const { size } = await fh.stat();
      if (size < this.offset) { this.offset = 0; this.rest = ''; } // rewritten
      if (size === this.offset) return [];
      const buf = Buffer.alloc(size - this.offset);
      await fh.read(buf, 0, buf.length, this.offset);
      this.offset = size;
      const text = this.rest + buf.toString('utf8');
      const parts = text.split('\n');
      this.rest = parts.pop();
      const out = [];
      for (const l of parts) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* skip */ } }
      return out;
    } finally { await fh.close(); }
  }
}

module.exports = { JsonlTail };
