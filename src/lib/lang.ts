// Lightweight per-sentence language detection for the 19 Chatterbox languages.
// Non-Latin scripts are identified by Unicode block; Latin languages by
// high-frequency function words plus distinctive diacritics.

const STOP: Record<string, string> = {
  en: 'the and is are you i to of it that what this with have was for not be do can my your me we they he she how why there here ' +
    'good great nice well yes okay please thanks thank just now say said try again luck let\'s',
  es: 'el la los las que y en es un una por con para no se lo mi tu yo pero muy como está estoy qué hola gracias también porque',
  fr: 'le la les et est un une je tu vous nous il elle que qui pas pour dans ce c\'est avec mais très bonjour merci oui suis du des',
  de: 'der die das und ist ich du nicht ein eine zu mit sie es wir ihr den dem auf für sehr ja nein hallo danke bin auch wie',
  it: 'il lo la gli le di che è un una per non sono ciao grazie mi ti con ma molto io sei anche come',
  pt: 'o os as que é um uma não eu você com para muito obrigado olá sim está sou mas também como',
  nl: 'de het een en is ik je jij niet van dat wat met zijn op voor ook maar heel hallo dank ja nee',
  sv: 'och är jag du det att en ett inte på med för som vi har hej tack mycket ja nej',
  da: 'og er jeg du det at en et ikke på med for som vi har hej tak meget ja nej',
  no: 'og er jeg du det at en et ikke på med for som vi har hei takk veldig ja nei',
  fi: 'ja on minä sinä se että ei en ole mitä kiitos hei hyvä kyllä olen tämä',
  pl: 'i w nie jest to się na że z do jak ja ty co tak cześć dziękuję bardzo',
  tr: 've bir bu da ne ben sen çok evet hayır merhaba teşekkür için ile mi',
  ms: 'dan yang di ini itu saya awak anda tidak ada dengan untuk ke terima kasih apa',
  sw: 'na ni ya wa kwa mimi wewe hii habari asante sana ndiyo hapana katika',
};
const STOPSETS = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v.split(' '))]));

// [pattern, languages it points to, weight per occurrence]
const MARKS: [RegExp, string[], number][] = [
  [/[ñ¿¡]/g, ['es'], 2],
  [/[áíóú]/g, ['es', 'pt'], 0.5],
  [/[çœèêàâîûëïù]/g, ['fr'], 1],
  [/ç/g, ['pt', 'tr'], 0.5],
  [/[ãõ]/g, ['pt'], 2],
  [/ß/g, ['de'], 2],
  [/ü/g, ['de', 'tr'], 1],
  [/[äö]/g, ['de', 'sv', 'fi'], 0.6],
  [/å/g, ['sv', 'da', 'no'], 1.5],
  [/[øæ]/g, ['da', 'no'], 2],
  [/[łąęśźżćń]/g, ['pl'], 2],
  [/[ğşı]/g, ['tr'], 2],
  [/[ì]/g, ['it'], 1],
];

/** Languages the full Chatterbox model speaks; anything else is routed to the fallback model. */
export const CHATTERBOX_LANGS = ['ar', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'hi', 'it', 'ko', 'ms', 'nl', 'no', 'pl', 'pt', 'sv', 'sw', 'tr'];
export const KOKORO_LANGS = ['en', 'es', 'fr', 'hi', 'it', 'ja', 'pt', 'zh'];
export const ZONOS3_LANGS = ['en', 'fr', 'de', 'es', 'it', 'pt', 'ja', 'zh', 'ko'];

const SCRIPTS: [RegExp, string][] = [
  [/[஀-௿]/, 'ta'],
  [/[ఀ-౿]/, 'te'],
  [/[ಀ-೿]/, 'kn'],
  [/[ഀ-ൿ]/, 'ml'],
  [/[ঀ-৿]/, 'bn'],
  [/[઀-૿]/, 'gu'],
  [/[਀-੿]/, 'pa'],
  [/[ऀ-ॿ]/, 'hi'],
  [/[؀-ۿ]/, 'ar'],
  [/[֐-׿]/, 'he'],
  [/[฀-๿]/, 'th'],
  [/[가-힯ᄀ-ᇿ]/, 'ko'],
  [/[぀-ヿ]/, 'ja'],
  [/[一-鿿]/, 'zh'],
  [/[Ѐ-ӿ]/, 'ru'],
  [/[Ͱ-Ͽ]/, 'el'],
];

const LATIN_LANGS = new Set(Object.keys(STOP));
export const isLatinLang = (code: string) => LATIN_LANGS.has(code);

/** Returns a language code, or null when the text gives no clear signal. */
export function detectLang(text: string): string | null {
  for (const [re, code] of SCRIPTS) if (re.test(text)) return code;
  return detectLatin(text);
}

/** Non-Latin script of a word, 'latin' if it has Latin letters, or null (numbers, punctuation). */
function scriptOf(word: string): string | null {
  for (const [re, code] of SCRIPTS) if (re.test(word)) return code;
  return /\p{Script=Latin}/u.test(word) ? 'latin' : null;
}

function detectLatin(text: string): string | null {
  const lower = text.toLowerCase();
  const words = lower.match(/[\p{L}']+/gu) ?? [];
  if (!words.length) return null;
  const score: Record<string, number> = {};
  for (const w of words) {
    for (const [lang, set] of Object.entries(STOPSETS)) if (set.has(w)) score[lang] = (score[lang] ?? 0) + 1;
  }
  for (const [re, langs, weight] of MARKS) {
    const n = lower.match(re)?.length ?? 0;
    if (n) for (const l of langs) score[l] = (score[l] ?? 0) + n * weight;
  }
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
  if (!ranked.length || ranked[0][1] < 2.5) return null;
  if (ranked.length > 1 && ranked[0][1] - ranked[1][1] < 1.0) return null;
  return ranked[0][0];
}

/**
 * Split text into runs that each go to TTS in one language.
 * - Within a sentence, text is split where the script changes, so
 *   "The word शौचालय means toilet" becomes English | Hindi | English.
 * - Latin-script text is identified per sentence; with no clear signal it keeps the
 *   previous Latin language (`prevLatin`), so English after a Hindi phrase stays English.
 */
export function splitByLanguage(text: string, prevLatin: string): { text: string; lang: string }[] {
  // colons often introduce a phrase in the other language ("You should say: Je suis…")
  const sentences = text.split(/(?<=[.!?…。।:])\s+|\n+/).filter((s) => s.trim());
  const out: { text: string; lang: string }[] = [];
  let latin = isLatinLang(prevLatin) ? prevLatin : 'en';
  const push = (t: string, lang: string) => {
    t = t.trim();
    if (!t) return;
    const last = out[out.length - 1];
    if (last && last.lang === lang) last.text += ' ' + t;
    else out.push({ text: t, lang });
  };
  for (const s of sentences) {
    // group words by script; punctuation/numbers stick to the preceding group
    const groups: { script: string | null; text: string }[] = [];
    for (const tok of s.split(/(\s+)/)) {
      const sc = /^\s+$/.test(tok) ? null : scriptOf(tok);
      const g = groups[groups.length - 1];
      if (g && (sc === null || g.script === sc || g.script === null)) {
        g.text += tok;
        if (g.script === null) g.script = sc;
      } else {
        groups.push({ script: sc, text: tok });
      }
    }
    const latinText = groups.filter((g) => g.script === 'latin').map((g) => g.text).join(' ');
    if (latinText.trim()) latin = detectLatin(latinText) ?? latin;
    for (const g of groups) push(g.text, g.script && g.script !== 'latin' ? g.script : latin);
  }
  return out;
}
