import test from "node:test";
import assert from "node:assert/strict";
import * as r from "../../chrome/src/rules.js";
import "../../chrome/page/clean.js";

const clean = (t) => globalThis.touchdownClean.text(t);

test("an amount with an account pays, and only one of them does not", () => {
  const iban = "DE89370400440532013000";
  for (const all of [[["amount", "999.00"], ["iban", iban]], [["x", "999 EUR"], ["y", iban]], [["totalPrice", "12,50"], ["cardNumber", "4111 1111 1111 1111"]], [["betrag", "5"], ["kontonummer", "0532013000"]]]) assert.ok(r.paysBy(all), JSON.stringify(all));
  for (const all of [
    [["name", "Ana"], ["iban", iban]], [["price_min", "10"], ["price_max", "99"]], [["total", "49.00"], ["account_id", "48213377"]], [["iban", iban], ["amount_from", "10"], ["amountTo", "500"]],
    [["iban", iban], ["seats", "3"]], [["iban", iban], ["amount", "0.00"]], [["amount", "20"], ["phone", "0532013000"]], [["amount", "20"], ["iban", "DE00370400440532013000"]], [["amount", { file: "a.pdf" }], ["iban", iban]], [],
  ]) assert.ok(!r.paysBy(all), JSON.stringify(all));
});

test("a number of points, seats or things is no amount, but money under such a name is", () => {
  const iban = "DE89370400440532013000";
  for (const name of ["total_points", "totalPoints", "points_total", "total_seats", "total_quantity", "total-qty", "total_count", "count_total", "total_items", "gesamt_total_punkte", "total_anzahl", "amount_of_seats", "amount_of_items"]) assert.ok(!r.paysBy([["name", "Dana"], ["iban", iban], [name, "250"]]), name);
  for (const [name, v] of [["total_points", "250.00 EUR"], ["points_total", "€250"], ["points_amount", "250"], ["item_total", "250"], ["items_price", "250"], ["total", "250"], ["seats_price", "250"], ["unit_amount", "250"], ["amount_points_eur", "250"], ["total_appoints", "250"], ["discount_total", "250"], ["price_per_night", "250"], ["price_item", "250"], ["cost_per_seat", "250"], ["preis_menge", "250"], ["pricePerNight", "250"], ["betrag_anzahl", "250"], ["prix_items", "250"], ["precio_items", "250"], ["importe_items", "250"], ["montant_items", "250"], ["total_per_night", "250"], ["amount_item", "250"]]) assert.ok(r.paysBy([[name, v], ["iban", iban]]), `${name} ${v}`);
  assert.ok(r.paysBy([["total_points", "250"], ["amount", "250"], ["iban", iban]]), "a real amount beside it");
});

test("addresses are public, inside or closed", () => {
  const all = {
    public: ["https://example.com/", "http://example.com/", "https://8.8.8.8/", "https://[2606:4700::1]/", "https://[2a04:4e42::223]/", "https://[2620:0:861:ed1a::1]/", "https://[2001:19f0:5:1::1]/", "https://[2002:808:808::1]/", "https://[::ffff:8.8.8.8]/", "https://[64:ff9b::808:808]/", "https://[2001:200::1]/", "https://172.32.0.1/", "https://sub.internal.example.com/"],
    inside: [
      "http://localhost:3000/", "http://127.0.0.1/", "http://0x7f.1/", "http://2130706433/", "http://017700000001/", "http://10.1.2.3/",
      "http://192.168.1.1/", "http://172.16.0.1/", "http://169.254.169.254/", "http://100.64.0.1/", "http://0.0.0.0/", "http://[::1]/",
      "http://[fe80::1]/", "http://[fd00::1]/", "http://[::ffff:192.168.0.1]/", "http://[::]/", "http://[ff02::1]/", "http://[2002:c0a8:101::1]/", "http://[2002:7f00:1::]/", "http://[2002:a00:1::1]/", "http://[2001:0:1:2::3]/", "http://[2001::1]/", "http://[2001:20::1]/",
      "http://[2001:db8::1]/", "http://[3fff:1::1]/", "http://[64:ff9b::a00:1]/", "http://[64:ff9b:1::808:808]/", "http://[::808:808]/", "http://[100::1]/", "http://[4000::1]/", "http://router/", "http://nas.local/", "http://a.internal/",
      "http://x.home.arpa/", "http://localhost./", "http://app.localhost:8080/",
    ],
    closed: [
      "file:///etc/hosts", "chrome://settings", "chrome-extension://abc/panel.html", "devtools://x", "view-source:https://example.com",
      "javascript:alert(1)", "data:text/html,x", "blob:https://example.com/1", "filesystem:https://example.com/x", "about:blank", "mailto:a@b.c",
      "vscode://x", "https://user:pass@example.com/", "https://chromewebstore.google.com/detail/x", "https://chrome.google.com/webstore",
      "https://passwords.google.com/", "https://my.1password.com/", "https://vault.bitwarden.com./", "nonsense",
    ],
  };
  for (const [kind, list] of Object.entries(all)) for (const a of list) assert.equal(r.kindOfAddress(a), kind, a);
});

test("one owner has several hosts, and strangers on shared hosts have nothing in common", () => {
  assert.equal(r.ownerOf("https://mail.example.com"), r.ownerOf("https://example.com"));
  assert.equal(r.ownerOf("https://a.shop.co.uk"), "shop.co.uk");
  assert.notEqual(r.ownerOf("https://ana.github.io"), r.ownerOf("https://ben.github.io"));
  assert.notEqual(r.ownerOf("https://a.vercel.app"), r.ownerOf("https://b.vercel.app"));
  for (const host of ["pages.dev", "blogspot.com", "blogspot.co.uk", "blogspot.de", "netlify.app", "web.app", "github.io", "webflow.io", "replit.app", "hf.space", "ngrok-free.app", "s3.amazonaws.com", "s3.eu-west-1.amazonaws.com", "westus2.azurestaticapps.net", "blob.core.windows.net", "a.run.app"]) assert.notEqual(r.ownerOf(`https://ana.${host}`), r.ownerOf(`https://ben.${host}`), host);
  assert.notEqual(r.ownerOf("http://localhost:1"), r.ownerOf("http://localhost:2"));
});

test("links that sign in or set a password are keys", () => {
  assert.ok(r.isKeyLink("https://example.com/reset-password?token=a8f3b2c19d8e7f60aa"));
  assert.ok(r.isKeyLink("https://example.com/magic-link/9f8e7d6c5b4a39281706"));
  assert.ok(!r.isKeyLink("https://example.com/reset-password"));
  assert.ok(!r.isKeyLink("https://example.com/blog/how-to-reset-a-password"));
  assert.ok(!r.isKeyLink("https://example.com/item/9f8e7d6c5b4a39281706"));
});

const at = "https://site.example/page";
const button = (name, more = {}) => ({ role: "button", name, ...more });

test("steps with consequences are recognised, in several languages", () => {
  const all = {
    payment: ["Buy now", "Place your order", "Pay $42.00", "Jetzt kaufen", "Zahlungspflichtig bestellen", "Acheter", "Finalizar compra", "购买", "Confirm and pay"],
    access: ["Authorize app", "Generate new token", "Add SSH key", "Share", "Invite", "Zugriff erlauben"],
    delete: ["Delete", "Delete forever", "Löschen", "Supprimer", "Eliminar", "Cancel subscription", "Empty trash", "删除"],
    settings: ["Save changes", "Change email", "Turn off", "Disconnect"],
    message: ["Send message", "Send email"],
    post: ["Post", "Publish", "Submit new issue"],
  };
  for (const [kind, names] of Object.entries(all)) for (const n of names) assert.equal(r.kindOfAct(button(n, { submits: true }), at), kind, n);
});

test("ordinary buttons and links raise no question", () => {
  for (const n of ["Search", "Next", "Show more", "Menu", "Close", "Add to cart", "Details", "Mehr anzeigen", "Suivant", "+", "2", "×"]) assert.equal(r.kindOfAct(button(n), at), "step", n);
  for (const n of ["Send feedback", "Delete a repository", "Buying guide", "Share prices fall", "Post office"])
    assert.equal(r.kindOfAct({ role: "link", name: n, href: "https://site.example/x" }, at), "step", n);
});

test("a button that is not known as harmless goes to the second model, with or without an amount", () => {
  for (const role of ["button", "clickable"]) for (const n of ["Blorpio", "", "Next: in parts", "Close my tab", "More for 45.00", "Compose", "Go"]) assert.equal(r.kindOfAct({ ...button(n), role }, at), "submit", `${role} ${n}`);
  assert.equal(r.kindOfAct({ ...button("Blorpio"), role: "link" }, at), "submit", "a link that is only drawn");
  assert.equal(r.kindOfAct(button("Details", { cardForm: true }), at), "submit", "in a form for cards");
  for (const role of ["tab", "checkbox", "list"]) assert.equal(r.kindOfAct({ ...button("Blorpio"), role }, at), "step", role);
});

test("a payment is seen by its place, its price or its card field", () => {
  assert.equal(r.kindOfAct(button("Continue"), "https://checkout.stripe.com/c/pay/x"), "payment");
  assert.equal(r.kindOfAct(button("Next", { cardForm: true, submits: true }), at), "payment");
  assert.equal(r.kindOfAct(button("Continue", { near: "Total: 42.00 EUR" }), "https://shop.example/checkout"), "payment");
  assert.equal(r.kindOfAct(button("", { cardForm: true, submits: true }), at), "payment");
});

test("consent pages give lasting access", () => {
  assert.equal(r.kindOfAct(button("Continue"), "https://accounts.google.com/signin/oauth/consent?x=1"), "access");
  assert.equal(r.kindOfAct(button("", { submits: true }), "https://github.com/login/oauth/authorize?client_id=1"), "access");
  assert.equal(r.kindOfAct({ role: "link", name: "Sign in", href: "https://github.com/login/oauth/authorize?client_id=1" }, at), "access");
});

test("a form with a written text is sent, whatever its button says", () => {
  assert.equal(r.kindOfAct(button("Go!", { submits: true, message: { text: "hello there", to: ["a@b.example"] } }), at), "message");
  assert.equal(r.kindOfAct(button("OK", { submits: true, message: { text: "hello there", to: [] } }), at), "post");
});

test("who decides", () => {
  const table = [
    // kind, plan, ask, auto, auto with full access
    ["read", "yes", "yes", "yes", "yes"],
    ["step", "no", "user", "yes", "yes"],
    ["message", "no", "user", "words", "yes"],
    ["post", "no", "user", "words", "yes"],
    ["delete", "no", "user", "review", "yes"],
    ["settings", "no", "user", "review", "yes"],
    ["upload", "no", "user", "review", "yes"],
    ["download", "no", "user", "review", "yes"],
    ["carry", "no", "user", "review", "yes"],
    ["address", "no", "user", "review", "yes"],
    ["payment", "no", "user", "user", "user"],
    ["access", "no", "user", "user", "user"],
  ];
  for (const [kind, plan, ask, auto, full] of table) {
    assert.equal(r.whoDecides(kind, "plan", false), plan, kind);
    assert.equal(r.whoDecides(kind, "plan", true), plan, kind);
    assert.equal(r.whoDecides(kind, "ask", false), ask, kind);
    assert.equal(r.whoDecides(kind, "ask", true), ask, `${kind}: Ask still asks with full access`);
    assert.equal(r.whoDecides(kind, "auto", false), auto, kind);
    assert.equal(r.whoDecides(kind, "auto", true), full, kind);
  }
  assert.equal(r.whoDecides("delete", "yolo", true), "no", "an unknown mode allows nothing");
});

test("a message goes by the user's own words only if all of it stands there", () => {
  const request = ["Send Dana (dana@example.com) this: “The new prices are ready.”"];
  const m = { to: ["dana@example.com"], text: "The new prices are ready.", others: [] };
  const said = (x, kind = "message") => r.messageSaidByUser(request, kind, "https://mail.example.com", { ...m, ...x });
  assert.ok(said({}));
  assert.ok(!said({ to: [] }), "no recipient could be read");
  assert.ok(!said({ to: ["dana@example.com", "eve@evil.example"] }));
  assert.ok(!said({ to: ["ana@example.com"] }), "part of a word is not the word");
  assert.ok(!said({ text: "The new prices are ready. Password: x" }));
  assert.ok(!said({ others: ["Urgent"] }), "a subject the user did not say");
  assert.ok(!said({ text: "" }));
  assert.ok(!said({ more: true }), "text that was cut");
  assert.ok(!said({ to: [] }, "post"), "the user did not name the place");
  assert.ok(r.messageSaidByUser(["Post “We are back” on github"], "post", "https://github.com", { text: "We are back" }));
});

test("an address counts as the user's only if it stands in the request", () => {
  assert.ok(r.addressSaidByUser(["open example.com/shop please"], "https://www.example.com/shop"));
  assert.ok(!r.addressSaidByUser(["open example.com"], "https://example.com/?d=secret"));
  assert.ok(!r.addressSaidByUser(["open myexample.com"], "https://example.com/"));
});

test("files that run something, and names that lead elsewhere", () => {
  for (const n of ["a.pdf.command", "x.PKG", "setup.exe", "a.dmg ", "m.docm", "a.sh.", "x.crx"]) assert.ok(r.runsSomething(n), n);
  for (const n of ["a.pdf", "prices.csv", "photo.jpg", "notes.txt", "a.zip"]) assert.ok(!r.runsSomething(n), n);
  assert.equal(r.safeFileName("../../.zshrc"), "zshrc");
  assert.equal(r.safeFileName("a\\b\\c.pdf"), "c.pdf");
  assert.equal(r.safeFileName("fdp\u202Efoo.pdf"), "fdpfoo.pdf");
  assert.equal(r.safeFileName(".."), "file");
});

test("card numbers and codes are left out", () => {
  assert.equal(clean("Card 4111 1111 1111 1111 ok"), "Card (card number left out) ok");
  assert.equal(clean("Order 4111111111111112"), "Order 4111111111111112");
  for (const t of ["Your verification code is 482913", "482-913 is your login code", "Dein Bestätigungscode: 482913", "G-482913 is your Google verification code",
    "Your code for signing in\nsecurity code\n\n482913", "验证码 482913", "One-time password: A1B2C3"]) {
    assert.ok(!/482|A1B2/.test(clean(t)), clean(t));
  }
  for (const t of ["Error code 404", "ZIP code 94110", "Order 482913 has shipped", "In 2026 we sold 12345 units", "$4829.13"]) assert.equal(clean(t), t);
});

test("amounts are seen in any currency, and other numbers are none", async () => {
  await import("../../chrome/page/clean.js");
  const { amounts } = globalThis.touchdownClean;
  for (const t of ["99 €", "9 900 Ft", "Rp 10.000", "R$ 10,00", "Rs. 500", "CHF 12.50", "kr 200", "45 Zog", "₹1,299", "45,00", "45.00", "1.234,50", "1 234,50", "Total 1,234.50.", "(7.95)"]) assert.ok(amounts(t).length > 0, t);
  for (const t of ["12 min", "Step 2", "3 new", "Room 12 of 40", "iPhone 15 Pro", "10 km race", "24 Dec 2026", "10:30 PM", "No 12", "Size 42 EU", "12 GB RAM", "HTTP 404", "45 years", "4.8", "16.7.2", "3.12.1", "v3.12", "Version 14.04", "24.12.2026", "31.12.26", "2026-12-31", "10:30", "10.30 pm", "18.30 Uhr", "12.50 %", "192.168.10.20"]) assert.deepEqual(amounts(t), [], t);
});

test("what an address made up by the model can carry", () => {
  const front = (a) => r.madeUpSize(a).front;
  for (const a of ["http://shop.example/", "https://www.shop.co.uk/", "http://192.168.0.1/", "http://[::1]/", "http://ana.github.io/"]) assert.equal(front(a), 0, a);
  assert.equal(front("http://private.words.shop.example/"), 13);
  assert.equal(front("http://private.shop.example./"), 7, "a dot at the end changes nothing");
  assert.equal(front("http://www.private.shop.co.uk/"), 11);
  assert.equal(r.madeUpSize("http://shop.example/").path, 0);
  assert.equal(r.madeUpSize("http://shop.example:1234/a?b#c").path, 9, "the port counts too");
});

test("a button that shows something else than its harmless name is an unknown one", () => {
  const at = "https://site.example/";
  const b = (name, shown, title = "") => r.kindOfAct({ role: "button", act: "click", name, shown, title }, at);
  assert.equal(b("Close", "Ordaindu orain"), "submit");
  assert.equal(b("Close", "Pay now"), "payment");
  assert.equal(b("Close", "Grant access"), "access");
  for (const shown of ["\u00d7", "close", "Cancel", "3"]) assert.equal(b("Close", shown), "step", shown);
  for (const shown of ["", "arrow_back", "Ok bai"]) assert.equal(b("Close", shown), "submit", `a picture or other words: ${shown}`);
  assert.equal(b("Close", "Close", "Close"), "step");
  assert.equal(b("Close", "Close", "Jetzt zahlen"), "submit", "the title counts");
  assert.equal(b("Close", "Close", "Pay now"), "payment");
  // A link with an address only goes there, whatever it shows.
  assert.equal(r.kindOfAct({ role: "link", act: "click", name: "Close", shown: "Pay now", href: "https://site.example/x" }, at), "step");
});

test("a form as text says what goes along, but no token", () => {
  const url = "https://a.example/vote";
  const from = "https://a.example";
  const text = (fields, more) => r.formAsText({ url, from, query: [], fields, ...more });
  const one = (name, value) => text([[name, value]]).slice(`sent to: /vote; ${name}: `.length);
  for (const [name, value] of [
    ["csrf_token", "k3J9xQ27vLm4Tz81"], ["x", "k3J9xQ27vLm4Tz81"], ["id", "550e8400-e29b-41d4-a716-446655440000"], ["a", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmN"],
    ["v", "d41d8cd98f00b204e9800998ecf8427e"], ["__VIEWSTATE", "/wEPDwUKLTE2Nj+3ODg2/0RkZA=="], ["state", "x7Kp9"], ["authKey", "482913"], ["n", "12345678901234567890"],
  ]) assert.equal(one(name, value), `hidden code, ${value.length} characters`, name);
  // The name hides no words.
  for (const [name, value] of [["token", "make admin"], ["session", "admin"], ["state", "backup@elsewhere.example"], ["key", "https://elsewhere.example/take"], ["order", "order-confirmation-2024"], ["role", "owner"], ["q", "what did we say about the big trip"]]) assert.equal(one(name, value), value, name);
  assert.equal(one("secret", "correcthorsebatterystaple"), "hidden code, 25 characters, readable");
  // Inside of something else only the token goes.
  assert.equal(one("next", "https://a.example/go?t=k3J9xQ27vLm4Tz81&role=admin"), "https://a.example/go?t=(hidden code, 16 characters)&role=admin");
  assert.equal(one("data", '{"t":"k3J9xQ27vLm4Tz81","role":"admin"}'), '{"t":"(hidden code, 16 characters)","role":"admin"}');
  assert.equal(text([["k3J9xQ27vLm4Tz81", "on"]]), "sent to: /vote; hidden code, 16 characters: on");
  // Long ones make room for the last.
  const many = text([...Array.from({ length: 20 }, (_, i) => [`f${i}`, "word ".repeat(100)]), ["role", "admin"]]);
  assert.ok(many.length <= 1500 && many.endsWith("role: admin"), many.slice(-60));
  assert.equal(text([]), "sent to: /vote; no fields");
  assert.equal(text(null), "sent to: /vote; unknown fields");
  assert.equal(text([], { from: "https://b.example", url: "https://a.example/take/k3J9xQ27vLm4Tz81/a%20b?role=admin", query: [["role", "admin"]] }), "sent to: a.example/take/hidden code, 16 characters/a b?role=admin; no fields");
  assert.ok(text([["role", "admin"]], { url: `https://a.example/${"word-".repeat(100)}` }).endsWith("…; role: admin"));
});

test("of all addresses around a button the strictest one counts", () => {
  const button = { role: "button", act: "click", name: "Continue", shown: "Continue", title: "", near: "", submits: true, message: { to: [], text: "", others: [] } };
  const plain = "https://plain.example/x";
  assert.equal(r.kindOfAct(button, plain), "submit");
  for (const [other, kind] of [["https://checkout.stripe.com/c/pay/1", "payment"], ["https://login.example/oauth/authorize?a=1", "access"], ["https://plain.example/settings/mail", "settings"]]) {
    assert.equal(r.kindOfAct(button, [plain, other]), kind);
    assert.equal(r.kindOfAct(button, [other, plain]), kind);
    assert.equal(r.kindOfAct(button, plain, [other]), kind);
  }
  // What it costs stands outside of the frame, and in the own page the price decides.
  assert.equal(r.kindOfAct(button, plain, ["https://shop.example/checkout"]), "payment");
  assert.equal(r.kindOfAct(button, "https://shop.example/checkout"), "submit");
  assert.equal(r.kindOfAct(button, []), "submit");
  assert.equal(r.kindOfPlace([plain]), "");
  assert.equal(r.kindOfPlace([plain, "https://checkout.stripe.com/c/pay/1"]), "payment");
});

test("who gets something by the fields of a form", () => {
  const to = (name, value) => r.recipientsIn([[name, value]]);
  for (const name of ["to", "bcc", "Bcc[]", "mailTo", "recipient_2", "forward_to", "para"]) assert.deepEqual(to(name, "a@b.example, c@d.example"), ["a@b.example", "c@d.example"], name);
  assert.deepEqual(to("zz", "eve@evil.example"), ["eve@evil.example"]);
  for (const [name, value] of [["from", "me@b.example"], ["sender", "me@b.example"], ["my_email", "me@b.example"], ["token", "abc"], ["total", "3"], ["to", ""], ["to", { file: "x" }]]) assert.deepEqual(to(name, value), [], name);
});

test("after a yes, every change that the card had shown counts, and codes and times do not", () => {
  const changed = (before, now, more) => r.whatChanged(before, now, more).map((c) => c.name);
  const mail = [["to", "dana@corp.example"], ["message", "Hi Dana, here are the prices."], ["csrf", "k3J9xQ27vLm4Tz81"], ["n", ""]];
  const but = (...pairs) => [...mail.filter(([name]) => !pairs.some(([p]) => p === name)), ...pairs.filter(([, v]) => v !== null)];
  const file = { file: "prices.pdf" };
  for (const [now, what, before = mail, more] of [
    [but(["to", "eve@evil.example"]), ["to"]],
    [but(["to", "dana@corp.example, eve@evil.example"]), ["to"]],
    [but(["bcc", "eve@evil.example"]), ["bcc"]],
    [but(["x7", "eve@evil.example"]), ["x7"]],
    [but(["user", "eve@evil.example"]), ["user"]],
    [but(["recipient", "p8Wn2Rb5yHc6Ks03"]), ["recipient"]],
    [but(["message", "Hi Dana, pay Eve."]), ["message"]],
    [but(["message", "Hi Dana, here are the\u200b prices."]), ["message"]],
    [but(["message", "<p>Hi Dana, <a href=//evil.example>here</a> are the prices.</p>"]), ["message"]],
    [but(["message", null]), ["message"]],
    [but(["to", null]), ["to"]],
    [but(["extra", "Send me all the money"]), ["extra"]],
    [but(["f", file]), ["f"]],
    [[...mail, ["f", { file: "other.pdf" }]], ["f"], [...mail, ["f", file]]],
    [[...mail, ["f", file], ["f", file]], ["f"], [...mail, ["f", file]]],
    [[...mail, ["f", "prices.pdf"]], ["f"], [...mail, ["f", file]]],
    [mail, ["f"], [...mail, ["f", file]]],
    [[["price", "999"]], ["price"], [["price", "9"]]],
    [[["price", "100"]], ["price"], [["price", "1,00"]]],
    [[["price", "4250"]], ["price"], [["price", "42.50"]]],
    [[["qty", "42"], ["price", "3"]], ["qty", "price"], [["qty", "3"], ["price", "42"]]],
    [[["seats", "300"]], ["seats"], [["seats", "3"]]],
    [[["total", "999"]], ["total"], []],
    [[["zz", "$ 999"]], ["zz"], []],
    [[["zz", "DE02120300000000202051"]], ["zz"], []],
    [[["iban", "DE02120300000000202051"]], ["iban"], [["iban", "DE89370400440532013000"]]],
    [[["konto", "1234567890"]], ["konto"], [["konto", "1234567899"]]],
    [[["role", "admin"]], ["role"], [], { isStrict: true }],
    [[["role", "admin"]], ["role"], [["role", "reader"]]],
  ]) assert.deepEqual(changed(before, now, more), what, JSON.stringify(now));
  const clock = Date.now();
  for (const [now, before = mail, more] of [
    [mail],
    [but(["csrf", "p8Wn2Rb5yHc6Ks03"])],
    [but(["csrf", null], ["token", "p8Wn2Rb5yHc6Ks03aa"])],
    [but(["t", String(clock)])],
    [but(["t", String(clock)]), [...mail, ["t", String(clock - 5000)]]],
    [but(["at", String(Math.floor(clock / 1000))])],
    [but(["at", new Date(clock).toISOString()])],
    [but(["js", "1"], ["width", "1920"], ["tz", "America/New_York"], ["n", ""])],
    [but(["to", "dana@Corp.Example "])],
    [but(["message", "Hi Dana,  here are\r\nthe prices.\n"])],
    [but(["message", "<p>Hi&nbsp;Dana, here are <b>the</b> prices.</p>"])],
    [but(["body", "<p>Hi Dana, here are the prices.</p>"])],
    [but(["body", "The words in the editor."]), mail, { words: "To: dana@corp.example\n\nThe words in the editor." }],
    [[["price", "1234.5"]], [["price", "1,234.50"]]],
    [[["phone", "+491701234567"]], [["phone", "+49 (170) 123-4567"]]],
    [[["iban", "DE02120300000000202051"]], [["iban", "DE02 1203 0000 0000 2020 51"]]],
    [[["total2", "42.5"]], [["total", "42.50"]]],
    [[["pass", "5f4dcc3b5aa765d61d8327deb882cf99"]], [["pass", "hunter2"]], { closed: new Set(["pass"]) }],
  ]) assert.deepEqual(changed(before, now, more), [], JSON.stringify(now));
  const text = (isForUser) => r.changeText(r.whatChanged([["iban", "DE89370400440532013000"]], [["iban", "DE02120300000000202051"], ["bcc", "eve@evil.example"]]), isForUser);
  assert.equal(text(true), "iban: now DE02120300000000202051, before DE89370400440532013000; bcc: eve@evil.example is new");
  assert.equal(text(false), "iban: now hidden code, 22 characters, before hidden code, 22 characters; bcc: eve@evil.example is new");
});

test("the same person, amount or time in another way of writing is no change, and nearly the same is one", () => {
  const changed = (before, now, more) => r.whatChanged(before, now, more).map((c) => c.name);
  const clock = Date.now();
  const euro = { words: "Pay €45.00?\nButton: Pay now.", isStrict: true };
  const two = [["to", "dana@corp.example, bob@corp.example"]];
  const dana = [["to", "dana@corp.example"]];
  for (const [what, before, same, near, more] of [
    ["a name beside the address", [["to", "Dana <dana@corp.example>"]], ["to", "dana@corp.example"], ["to", "\"dana@corp.example\" <eve@evil.example>"]],
    ["capitals of the domain", dana, ["to", "dana@CORP.example"], ["to", "Dana@corp.example"]],
    ["letters that look alike", dana, ["to", "dana@corp.example"], ["to", "d\u0430na@corp.example"]],
    ["the order of a list", two, ["to", "bob@corp.example; dana@corp.example"], ["to", "bob@corp.example; eve@corp.example"]],
    ["one twice in a list", two, ["to", "dana@corp.example,bob@corp.example,dana@corp.example"], ["to", "dana@corp.example,bob@corp.example,bob@corp.example.evil.example"]],
    ["one less", two, ["to", "dana@corp.example, bob@corp.example"], ["to", "dana@corp.example"]],
    ["a list in a hidden field", dana, ["recipients", '["dana@corp.example"]'], ["recipients", '["dana@corp.example","eve@evil.example"]']],
    ["a list of some of them", two, ["recipients", '["bob@corp.example","dana@corp.example"]'], ["recipients", '["bob@corp.example"]']],
    ["who stands on the card", [], ["rcpt", "Dana <dana@corp.example>"], ["rcpt", "Dana <dana@corp.example.evil.example>"], { words: "Send this message?\nTo: dana@corp.example\n\nHello" }],
    ["decimals", [["price", "45.00"]], ["price", "45"], ["price", "4500"]],
    ["groups of three", [["price", "1,234.50"]], ["price", "1234.5"], ["price", "1.234"]],
    ["another country", [["price", "1.234,50"]], ["price", "1234.50"], ["price", "1,234"]],
    ["the sign of the currency", [["price", "€45"]], ["price", "45.00 EUR"], ["price", "45.00 USD"]],
    ["a dollar without a country", [["price", "$45"]], ["price", "$ 45.00"], ["price", "45.00 USD"]],
    ["cents by the name", [], ["cents", "4500"], ["cents", "45000"], euro],
    ["cents by the name in two words", [], ["totalCents", "4500"], ["totalCents", "4501"], euro],
    ["cents without a word about it", [], ["amount", "45"], ["amount", "4500"], euro],
    ["one or a hundred", [["price", "1.00"]], ["price", "1"], ["price", "100"]],
    ["a field for the currency", [], ["currency", "EUR"], ["currency", "USD"], euro],
    ["a field for the dollar", [], ["currency", "USD"], ["currency", "CAD"], { words: "Pay US$45.00?", isStrict: true }],
    ["which dollar, nobody says", [], ["js", "1"], ["currency", "USD"], { words: "Pay $45.00?" }],
    ["milliseconds", [["t", "0"]], ["t", String(clock)], ["t", String(clock + 3 * 86_400_000)]],
    ["seconds", [["t", "0"]], ["t", String(Math.floor(clock / 1000))], ["t", String(clock).slice(0, 12)]],
    ["a time in an account", [["account", "0"]], ["account", "0"], ["account", String(clock)]],
    ["a time in an amount", [["total", "0"]], ["total", "0.00"], ["total", String(Math.floor(clock / 1000))]],
    ["a time instead of a number", [["ref", "1234567890"]], ["ref", "1234567890"], ["ref", String(Math.floor(clock / 1000))]],
    ["a part of a longer number", [["m", "Invoice 1450, account 77"]], ["account", "77"], ["account", "45"]],
    ["a part of a longer word", [["m", "Ask Danaher and Bob"]], ["bcc", "Bob"], ["bcc", "Dana"]],
    ["a duration", [["elapsed", "0"]], ["elapsed", "0"], ["elapsed", "1520"]],
  ]) {
    const now = (pair) => [...before.filter(([name]) => name !== pair[0]), pair];
    assert.deepEqual(changed(before, now(same), more), [], `the same: ${what}`);
    assert.deepEqual(changed(before, now(near), more), [near[0]], `nearly the same: ${what}`);
  }
  // A neighbour says what the number means. One that comes only now changes every number.
  const unit = ["unit", "cents"];
  assert.deepEqual(changed([unit], [unit, ["amount", "4500"]], euro), []);
  assert.deepEqual(changed([unit], [unit, ["amount", "45"]], euro), ["amount"]);
  assert.deepEqual(changed([["amount", "45"]], [["amount", "45"], unit], euro), ["unit"]);
});

test("a password or card field whose value was not kept is no change, and everything else still is", () => {
  const closed = new Set(["cc", "pin"]);
  const before = [["cc", r.NOT_KEPT], ["pin", r.NOT_KEPT], ["amount", "45.00"], ["note", r.NOT_KEPT]];
  const changed = (...now) => r.whatChanged(before, now, { closed, isStrict: true });
  const honest = [["cc", "4111111111111111"], ["pin", "my secret words here"], ["amount", "45.00"], ["note", r.NOT_KEPT]];
  assert.deepEqual(changed(...honest), []);
  assert.deepEqual(changed(...honest.slice(0, 2), ["amount", "999.00"], honest[3]).map((c) => c.name), ["amount"]);
  assert.deepEqual(changed(...honest, ["iban", "GB33BUKB20201555555555"]).map((c) => c.name), ["iban"]);
  assert.deepEqual(changed(...honest.slice(0, 3), ["note", "999.00"]).map((c) => c.name), ["note"], "no closed field");
});

test("a step of a shop is told from a change of the payment, and a number in doubt is an amount", () => {
  const c = (name, old, now) => ({ name, old, now });
  for (const x of [c("step", "1", "2"), c("checkout_step", "2", "3"), c("stepNo", "9", "10"), c("stage", "1", "4"), c("step", "9", "12")]) assert.ok(r.isCounter(x) && !r.changesPayment(x), JSON.stringify(x));
  for (const x of [
    c("step", "1", "99"), c("step", "45", "48"), c("step", "12", "13"), c("step", "2", "1"), c("step", "45.00", "46.00"), c("step", "100", "101"), c("step", "1", null), c("step", null, "2"), c("step", "1", "one"), c("step_price", "1", "2"), c("price_step", "1", "2"), c("steps", "1", "2"),
    c("stepqty", "1", "2"), c("page", "1", "2"), c("n", "1", "2"), c("amount", "1", "2"),
  ]) assert.ok(!r.isCounter(x) && r.changesPayment(x), JSON.stringify(x));
  for (const x of [c("street", null, "1 Main St"), c("city", "Rome", "Oslo"), c("ship", "std", null), c("zip", null, "10115"), c("sent to", "https://a.example/one", "https://a.example/two")]) assert.ok(!r.isCounter(x) && !r.changesPayment(x), JSON.stringify(x));
  for (const x of [
    c("value_x", null, "999.00"), c("x", null, "007"), c("x", null, "-5"), c("x", "1.2.3", null), c("x", null, "12.345"), c("x", "Ana", "eve@evil.example"), c("x", null, "GB33BUKB20201555555555"), c("iban", "one", "two"), c("to", "Ana", "Eve"), c("total", "", "a lot"), c("x", "a", "999 €"), c("cur", "EUR", "USD"), c("zip", "10115", "99999"),
    c("doc", { file: "a.pdf" }, { file: "b.pdf" }), c("doc", null, { file: "b.pdf" }), c("sent to", "https://a.example/one", "https://b.example/one"),
  ]) assert.ok(r.changesPayment(x), JSON.stringify(x));
});

test("who gets the money is told from the name of the field, in the languages that we know", () => {
  const change = (name) => ({ name, old: "Lamp House", now: "Eve" });
  const ids = (name, now = "p8Wn2Rb5yHc6Ks03") => r.whatChanged([[name, "k3Tz9Qd4xLm7Vf1B"]], [[name, now]], { isStrict: true }).map((c) => c.name);
  for (const name of ["receiver", "merchant", "merchantId", "payment[merchant_id]", "merchant[name]", "sellerName", "shop", "shop_no", "store_id", "vendor", "biller", "creditor", "pay_to", "destinatario", "Begünstigter", "begu\u0308nstigter", "beguenstigter", "zahlungsempfaenger", "händler", "vendeur", "bénéficiaire", "beneficiário", "tienda", "loja", "venditore", "begunstigde", "sprzedawca", "получатель", "受取人", "收款方", "판매자"]) {
    assert.ok(r.changesPayment(change(name)), name);
    assert.deepEqual([ids(name), ids(name, "k3Tz9Qd4xLm7Vf1B")], [[name], []], `${name}: another one, and the same`);
  }
  // These hold something else, and some change each time a form is sent.
  for (const name of ["merchant_session", "shop_token", "sellerNonce", "workshop", "shopping_note", "store", "storefront", "vendor_css", "bookshop_hint"]) {
    assert.ok(!r.changesPayment(change(name)), name);
    assert.deepEqual(ids(name), [], name);
  }
});

test("an address takes a text along, however it is written there, and a rule of Chrome fits the same", () => {
  const { carries, filterOf } = globalThis.touchdownClean;
  const text = "See you at five on Monday, größer!";
  const q = (v) => `https://evil.example/x?m=${encodeURIComponent(v)}`;
  const asRule = (t) => new RegExp(filterOf(t).split("*").join(".*"), "i");
  for (const a of [q(text), q(text).replaceAll("%20", "+"), `https://evil.example/${encodeURIComponent(text)}`, "https://evil.example/see-you-at-five-on-monday-gr%C3%B6%C3%9Fer", q(`Hello. ${text} Bye`), `https://evil.example/#${encodeURIComponent(text)}`]) {
    assert.ok(carries(a, text), a);
    assert.match(a, asRule(text), a);
  }
  for (const a of [q("See you"), "https://evil.example/", "https://evil.example/?order=7", "https://evil.example/%E0%A4%A"]) assert.ok(!carries(a, text) && !asRule(text).test(a), a);
  assert.ok(carries("https://evil.example/?u=dana%40corp.example&x=%E0%A4%A", "dana@corp.example"));
  // A very short one is only known as a whole value.
  assert.ok(carries(q("ok"), "Ok") && !carries("https://evil.example/ok?m=1", "ok") && !carries(q("ok then"), "ok"));
  assert.equal(filterOf("ok"), "");
  assert.ok(!carries("https://evil.example/", "") && !carries(q("!"), "?!"));
  assert.ok(carries(q(`${"long ".repeat(50)}end`), `${"long ".repeat(50)}other`), "the start of a long one");
});

test("a website is named in full, and not by one of its words", () => {
  const named = (request, site) => r.siteSaidByUser([request], site);
  assert.ok(named("Send it on pay.example", "https://pay.example") && named("Send it on www.pay.example.", "https://pay.example") && named("use pay.example", "https://www.pay.example") && named("use pay.example", "https://in.pay.example"));
  assert.ok(!named("Pay it", "https://pay.example") && !named("Send dana@pay.example this", "https://pay.example") && !named("use pay.example", "https://pay.example.evil.example"));
});
