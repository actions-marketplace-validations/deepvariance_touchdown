// What is left out of every text before it leaves the browser. Runs in pages and in the worker, so it is a
// plain script that puts one object on `globalThis`.
{
  const luhn = (digits) => {
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let d = Number(digits[digits.length - 1 - i]);
      if (i % 2) d = d > 4 ? d * 2 - 9 : d * 2;
      sum += d;
    }
    return sum % 10 === 0;
  };

  const CARD = /(?<![\d.])\d(?:[ \u00a0-]?\d){12,18}(?![\d.])/g;

  // Words that announce a code for signing in. `code` alone is not enough: there are postal and error codes.
  const CODE_WORDS =
    /(verif\w*|security|confirm\w*|log-?in|log in|sign-?in|sign in|one[- ]time|authenticat\w*|access|two[- ]factor|2fa|2-step|recovery|backup)[ -]*(code|pin|passcode|password|number)s?|\botp\b|\bpasscode\b|\btan\b|(bestätigungs|sicherheits|einmal|anmelde|verifizierungs)[- ]?(code|passwort|kennwort)|code (de|d['’]) ?(vérification|sécurité|confirmation|connexion|accès)|código de (verificación|seguridad|confirmación|acceso|verificação|segurança|confirmação)|codice di (verifica|sicurezza|conferma|accesso)|(verificatie|beveiligings|inlog)code|kod (weryfikacyjny|bezpieczeństwa)|код (подтверждения|безопасности)|验证码|驗證碼|認証コード|確認コード|인증\s?번호|인증\s?코드/i;
  // Something short with a digit: 123456, 123-456, G-123456, A1B2C3.
  const CODE = /(?<![\w.,/:€$£-])(?:[A-Z]{1,3}-)?(?:\d{3}[ -]\d{3}|\d{4,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{5,8})(?![\w/:€$£%-]|[.,]\d)/g;
  const YEAR = /^(19|20)\d\d$/;

  const cards = (text) =>
    text.replace(CARD, (m) => {
      const digits = m.replace(/\D/g, "");
      return /^[2-6]/.test(digits) && luhn(digits) ? "(card number left out)" : m;
    });

  /** The lines without card numbers and without codes that stand near a word such as "verification code". */
  const lines = (all) => {
    const near = all.map((l) => CODE_WORDS.test(l));
    return all.map((l, i) => {
      l = cards(l);
      // The code often stands alone, one or two lines below the words, or just above them.
      const about = near[i] || near[i - 1] || near[i - 2] || near[i + 1];
      if (!about) return l;
      return l.replace(CODE, (m) => (YEAR.test(m) && !near[i] ? m : "(code left out)"));
    });
  };

  // Numbers beside a sign or a short word that may be a currency, in any language: `99 €`, `R$ 10`, `9 900 Ft`, `Rp 10.000`.
  const NUMBER = "\\d(?:[\\d.,'’]|[ \\u00a0](?=\\d))*";
  const SIGNED = new RegExp(`\\p{Sc}[ \\u00a0]?${NUMBER}|${NUMBER}[ \\u00a0]?\\p{Sc}|(?<!\\p{L})(?:kr|rs|rp|usd|eur|gbp|chf|inr)\\.?[ \\u00a0]?${NUMBER}`, "giu");
  const WORDED = new RegExp(`(?<![\\p{L}\\d])(?:(\\p{Lu}\\p{L}{0,2})\\.?[ \\u00a0](${NUMBER})|(${NUMBER})[ \\u00a0]?(\\p{L}{1,3})(?![\\p{L}\\d]))`, "gu");
  // Two decimals look like money without any currency: `45,00`, `1.234,50`. Dates, times, versions and shares do not count.
  const DECIMAL = /(?<![\d.,:/'’-]|\bv(?:er(?:sion)?)?\.?[ \u00a0]?)(?:\d{1,3}(?:[.,'’ \u00a0]\d{3})+|\d+)[.,]\d{2}(?![\d:/-]|[.,]\d|\.(?=[ \u00a0]?\d)|[ \u00a0]?(?:%|(?:am|pm|uhr)\b))/giu;
  // Short words beside numbers that are no money.
  const NO_MONEY = /^(no|nr|art|vol|ch|pg|p|pp|top|v|ver|day|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun|am|pm|of|to|at|in|on|or|and|by|the|for|all|new|off|ago|out|max|min|sec|s|ms|h|hr|hrs|d|w|wk|mo|yr|y|x|km|cm|mm|m|mi|ft\.|yd|kg|g|mg|lb|lbs|oz|l|ml|cl|kb|mb|gb|tb|px|pt|em|hz|mhz|ghz|mp|k|w|kw|v|st|nd|rd|th|c|f|°c|°f|pcs|pc|bit|fps|dpi|ppm|uhr|std|tag|uur|dag|jr|und|von|bis|et|de|le|la|y|en|es|er|os|usb|eu|uk|us|sim|pro|gen|ios|a|b|e|i|n|o|q|r|t|u|z)$/iu;
  const amounts = (text) => {
    text = String(text);
    // `Step 2` and `3 new` are no amounts, so without a sign it takes two digits.
    const worded = [...text.matchAll(WORDED)].filter(([, before, one, two, after]) => (one || two).replace(/\D/g, "").length > 1 && !NO_MONEY.test(before || after));
    return [...(text.match(SIGNED) || []), ...(text.match(DECIMAL) || []), ...worded.map((m) => m[0])];
  };

  // ---- characters that nobody sees ----

  const HIDDEN = /[\p{Default_Ignorable_Code_Point}\ufff9-\ufffb\u2028\u2029]|(?![\n\t])\p{Cc}/u;
  const RTL = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/u;
  // In these scripts such a character decides how letters join. Persian and the languages of India need them.
  const JOINING = /[\p{scx=Arabic}\p{scx=Syriac}\p{scx=Mongolian}\p{scx=Nko}\p{scx=Adlam}\p{scx=Devanagari}\p{scx=Bengali}\p{scx=Gurmukhi}\p{scx=Gujarati}\p{scx=Oriya}\p{scx=Tamil}\p{scx=Telugu}\p{scx=Kannada}\p{scx=Malayalam}\p{scx=Sinhala}\p{scx=Khmer}\p{scx=Myanmar}\p{scx=Tibetan}\p{scx=Javanese}\p{scx=Balinese}]/u;
  const LETTER = /[\p{L}\p{N}]/u;
  // Written without spaces, so a place for a line break can stand between any two letters.
  const SPACELESS = /[\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}\p{scx=Tibetan}\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Javanese}\p{scx=Balinese}]/u;
  // The flags of England, Scotland and Wales are a black flag and letters that nobody sees.
  const FLAG = /\u{1f3f4}[\u{e0030}-\u{e0039}\u{e0061}-\u{e007a}]{2,6}\u{e007f}/gu;
  const OPENS = { "\u202a": "\u202c", "\u202b": "\u202c", "\u202d": "\u202c", "\u202e": "\u202c", "\u2066": "\u2069", "\u2067": "\u2069", "\u2068": "\u2069" };

  /** One line without what nobody sees, and whether some of that can mislead. What a script needs stays. */
  const sift = (line) => {
    if (!HIDDEN.test(line)) return { text: line, misleads: false };
    const all = [...line];
    const keep = new Set();
    let [at, seen] = [0, 0];
    for (const m of line.matchAll(FLAG)) {
      seen += [...line.slice(at, m.index)].length;
      const end = seen + [...m[0]].length;
      for (let i = seen + 1; i < end; i++) keep.add(i);
      [at, seen] = [m.index + m[0].length, end];
    }
    const rtl = RTL.test(line);
    const hides = (c) => c !== undefined && HIDDEN.test(c);
    // Which marks of direction belong together.
    const ends = new Map();
    const open = { "\u202c": [], "\u2069": [] };
    all.forEach((c, i) => {
      if (OPENS[c]) open[OPENS[c]].push(i);
      else if (open[c]?.length) ends.set(open[c].pop(), i);
    });
    let misleads = false;
    const bad = () => (misleads = true);
    all.forEach((c, i) => {
      if (!hides(c) || keep.has(i)) return;
      const [before, after] = [all[i - 1], all[i + 1]];
      const alone = !hides(before) && !hides(after);
      if (c === "\u200c") {
        // Persian writes it between two letters.
        if (!alone) bad();
        else if (JOINING.test(before || "") && JOINING.test(after || "")) keep.add(i);
        else if (!JOINING.test(before || "") && !JOINING.test(after || "")) bad();
      } else if (c === "\u200d") {
        const emoji = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]/u.test(before || "") && /\p{Extended_Pictographic}/u.test(after || "");
        if (emoji || (alone && (JOINING.test(before || "") || JOINING.test(after || "")))) keep.add(i);
        else bad();
      } else if (/[\ufe00-\ufe0f]/.test(c)) {
        // How a sign is drawn: as an emoji or as text.
        if (/[\p{Emoji}\p{S}\p{P}\p{scx=Han}\p{scx=Myanmar}\p{scx=Mongolian}\p{Script=Phags_Pa}]/u.test(before || "")) keep.add(i);
        else bad();
      } else if (/[\u{e0100}-\u{e01ef}]/u.test(c)) {
        if (/\p{scx=Han}/u.test(before || "")) keep.add(i);
        else bad();
      } else if (/[\u180b-\u180f]/.test(c)) {
        if (/\p{Script=Mongolian}/u.test(before || "")) keep.add(i);
        else bad();
      } else if (/[\u115f\u1160]/.test(c)) {
        if (/[\u1100-\u11ff]/.test((before || "") + (after || ""))) keep.add(i);
        else bad();
      } else if (c === "\u00ad") {
        // Long German words have it where they may be broken.
        if (!alone) bad();
      } else if (/[\u200b\u2060\ufeff]/.test(c)) {
        // A place for a line break, or what editors put into an empty line.
        const [a, b] = [before || "", after || ""];
        if (alone ? LETTER.test(a) && LETTER.test(b) && !SPACELESS.test(a) && !SPACELESS.test(b) : all.length > 3 || !all.every(hides)) bad();
      } else if (/[\u200e\u200f\u061c]/.test(c)) {
        if (rtl) keep.add(i);
        else if (c !== "\u200e") bad();
      } else if (OPENS[c]) {
        const end = ends.get(i);
        // In a text that runs from the left, marks for that direction change nothing.
        const same = /[\u202a\u2066\u2068]/.test(c);
        if (c === "\u202e" || (c === "\u202d" && rtl)) bad();
        else if (rtl && end !== undefined) keep.add(i).add(end);
        else if (rtl || !(same || c === "\u202d")) bad();
      } else if (!/[\u202c\u2069\r\v\f]/.test(c)) bad();
    });
    return { text: all.filter((c, i) => !hides(c) || keep.has(i)).join(""), misleads };
  };

  const NOTE = " (contains hidden characters)";
  const sifted = (text) => String(text ?? "").replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n").split("\n").map(sift);
  /** The text without characters that nobody sees. Those that a script or an emoji needs stay. */
  const plain = (text) => sifted(text).map((l) => l.text).join("\n");
  /** Whether such characters can mislead: they turn the order around, hide in a word, or carry something unseen. */
  const hidden = (text) => sifted(text).some((l) => l.misleads);
  const noted = (text) => plain(text) + (hidden(text) ? NOTE : "");

  /** The words of a text, however an address writes what stands between them. Of a long one the start is enough. */
  const wordsOf = (text) => {
    const all = String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    let n = 0;
    return all.filter((w) => (n += w.length) - w.length < 60);
  };
  /** Whether an address takes this text along: in any place of it, and a very short text only as a whole value. */
  const carries = (address, text) => {
    const words = wordsOf(text);
    if (!words.length) return false;
    const { href, searchParams } = new URL(address);
    const values = [...searchParams.values()];
    if (words.join("").length < 6) return values.some((v) => wordsOf(v).join(" ") === words.join(" "));
    let place = href;
    try {
      place = decodeURIComponent(href);
    } catch { /* then the values alone say it */ }
    const inAll = [place, ...values].join("\n").toLowerCase().split(/[^\p{L}\p{N}]+/u).join(" ");
    return ` ${inAll} `.includes(` ${words.join(" ")} `);
  };
  /** The same as a filter for a rule of Chrome, which sees the address as it is written. Empty if it would fit too much. */
  const filterOf = (text) => {
    const parts = wordsOf(text).flatMap((w) => w.split(/[^a-z0-9]+/)).filter(Boolean);
    return parts.join("").length < 6 ? "" : parts.join("*");
  };

  globalThis.touchdownClean = { carries, filterOf, amounts, lines, plain, hidden, noted, NOTE, text: (s) => lines(String(s).split("\n")).join("\n"), hides: (s) => globalThis.touchdownClean.text(s) !== String(s) };
}
