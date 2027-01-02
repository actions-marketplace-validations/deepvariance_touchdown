import test from "node:test";
import assert from "node:assert/strict";
import "../../chrome/page/clean.js";

const { plain, hidden, noted } = globalThis.touchdownClean;

test("characters that languages and emoji need stay, and nothing is said about them", () => {
  const ordinary = {
    Persian: "می\u200cخواهم کتاب\u200cها را بخرم",
    "Persian abbreviation": "سال ۱۴۰۵ ه\u200d.ش",
    "Arabic with marks": "السعر 100\u200f ريال، \u2067رقم 42\u2069 مِن\u200eABC",
    "Arabic with vowels": "مُحَمَّد",
    Hebrew: "שלום\u200f, הפגישה ב-10:30\u200f (\u2066Main St. 5\u2069)",
    "Hebrew with an older mark": "\u202bשלום Anna\u202c",
    Hindi: "क्\u200dष और क्\u200cष",
    Malayalam: "ന്\u200d",
    family: "👨\u200d👩\u200d👧\u200d👦 and 👩🏽\u200d💻",
    heart: "❤\ufe0f and 🏳\ufe0f\u200d🌈 and 1\ufe0f⃣",
    flags: "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f} plays 🇫🇷",
    Japanese: "葛\u{e0100}城市",
    "two lines": "one\n\ttwo",
  };
  for (const [name, text] of Object.entries(ordinary)) {
    assert.equal(plain(text), text, name);
    assert.equal(hidden(text), false, name);
    assert.equal(noted(text), text, name);
  }
});

test("what only breaks lines or changes nothing is left out without a word", () => {
  const quiet = {
    "Donau\u00addampf\u00adschiff": "Donaudampfschiff",
    "example.com/\u200blong/\u200bpath": "example.com/long/path",
    "\u200b": "",
    "\ufeff\nHello\u200b": "\nHello",
    "ไป\u200bโรงเรียน": "ไปโรงเรียน",
    "12\u200e/24": "12/24",
    "Call \u202a+49 30 123\u202c": "Call +49 30 123",
    "Hello \u2068Anna\u2069": "Hello Anna",
    "\u202d+49 30\u202c": "+49 30",
    "a\r\nb\u2028c": "a\nb\nc",
  };
  for (const [text, want] of Object.entries(quiet)) assert.equal(noted(text), want, JSON.stringify(text));
});

test("what can mislead is taken out and said", () => {
  const bad = {
    "Pay \u202e001\u202c now": "Pay 001 now",
    "\u202eeteled": "eteled",
    "gpj.\u2067exe\u2069": "gpj.exe",
    "50\u200f-100": "50-100",
    "De\u200blete": "Delete",
    "Hi\u200b\u200c\u200b\u200c\u200b there": "Hi there",
    "Hi\u{e0073}\u{e0065}\u{e006e}\u{e0064} there": "Hi there",
    "😀\ufe01\ufe02\ufe03": "😀\ufe01",
    "שלום \u202e001\u202c": "שלום 001",
    "שלום \u2067Anna": "שלום Anna",
    "م\u200c\u200d\u200cن": "من",
    "a\u3164b": "ab",
    "a\u0000b": "ab",
    "🏴\u{e0067}\u{e0062}": "🏴",
  };
  for (const [text, want] of Object.entries(bad)) assert.equal(noted(text), `${want} (contains hidden characters)`, JSON.stringify(text));
  assert.equal(noted("first \u202eline\u202c\nsecond"), "first line\nsecond (contains hidden characters)");
});
