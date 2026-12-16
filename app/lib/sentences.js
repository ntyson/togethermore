// Splits streamed text into speakable sentences so TTS can start before Claude finishes.
export class SentenceSplitter {
  constructor(minLength = 12) {
    this.buf = "";
    this.minLength = minLength;
  }
  push(text) {
    this.buf += text;
    const out = [];
    const re = /[.!?…]+["')\]]*\s+|\n+/g;
    let last = 0;
    let m;
    while ((m = re.exec(this.buf))) {
      const end = m.index + m[0].length;
      const piece = this.buf.slice(last, end).trim();
      if (piece.length >= this.minLength) {
        out.push(piece);
        last = end;
      }
    }
    this.buf = this.buf.slice(last);
    return out;
  }
  flush() {
    const rest = this.buf.trim();
    this.buf = "";
    return rest;
  }
}
