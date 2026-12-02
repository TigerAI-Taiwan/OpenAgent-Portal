// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft

const fullwidth = (value) => value.replace(/[!-~]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0));
const encoded = Buffer.from("password=FAKEENCODEDMARKER").toString("base64");
export const fakeSecrets = [
  [fullwidth("sk-FAKEWIDEMARKER") + "\u200b", /FAKEWIDEMARKER|ＦＡＫＥＷＩＤＥＭＡＲＫＥＲ/u],
  ["ghp_FAKEFIRST\n FAKESECOND", /FAKEFIRST|FAKESECOND/],
  [encoded, new RegExp(encoded + "|FAKEENCODEDMARKER")],
  ["https://FAKEUSERMARKER:FAKEPASSMARKER@redaction.invalid/", /FAKEUSERMARKER|FAKEPASSMARKER/],
  ["https://redaction.invalid/?%61ccess_token=FAKEURLMARKER", /FAKEURLMARKER/],
];

export const secretFixture = fakeSecrets.map(([text]) => `憑證：${text}。`).join("\n");
