// Languages, voices and default settings, shared by the popup and the background worker.
export const TARGETS = {
  fa: { name: 'Persian', voices: { 'fa_IR-ganji': 'Ganji', 'fa_IR-amir': 'Amir' } },
  sv: { name: 'Swedish', voices: { 'sv_SE-nst': 'NST', 'sv_SE-alma': 'Alma' } },
  en: { name: 'English', voices: { 'en_US-ljspeech': 'Linda', 'en_US-joe': 'Joe' } },
};

// Only needed when automatic detection gets it wrong.
export const SOURCES = {
  auto: 'Detect automatically',
  ar: 'Arabic', zh: 'Chinese', da: 'Danish', nl: 'Dutch', en: 'English', fi: 'Finnish', fr: 'French',
  de: 'German', el: 'Greek', he: 'Hebrew', hi: 'Hindi', id: 'Indonesian', it: 'Italian', ja: 'Japanese',
  ko: 'Korean', no: 'Norwegian', fa: 'Persian', pl: 'Polish', pt: 'Portuguese', ro: 'Romanian', ru: 'Russian',
  es: 'Spanish', sv: 'Swedish', th: 'Thai', tr: 'Turkish', uk: 'Ukrainian', ur: 'Urdu', vi: 'Vietnamese',
};

const DEFAULTS = { target: 'fa', source: 'auto', voices: {}, duck: 15, subtitles: true, mode: 'auto' };

export async function getSettings() {
  const s = await chrome.storage.local.get(DEFAULTS);
  const { name, voices } = TARGETS[s.target];
  const chosen = s.voices[s.target];
  return { ...s, targetName: name, voice: voices[chosen] ? chosen : Object.keys(voices)[0] };
}
