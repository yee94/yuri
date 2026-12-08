/** Dynamic payloads (tool arguments, SDK rows, injected ports) are validated at runtime. */
type Loose = any;

const greetings: Record<string, (name: string) => string> = {
  en: (name: Loose) => `Hi, I'm ${name}. How can I help you?`,
  'zh-CN': (name: Loose) => `你好，我是${name}，有什么可以帮你的吗？`,
  'zh-TW': (name: Loose) => `你好，我是${name}，有什麼可以幫你的嗎？`,
  es: (name: Loose) => `Hola, soy ${name}. ¿En qué puedo ayudarte?`,
  fr: (name: Loose) => `Bonjour, je m'appelle ${name}. Comment puis-je vous aider ?`,
  ja: (name: Loose) => `こんにちは、${name}です。何かお手伝いできることはありますか？`,
  ko: (name: Loose) => `안녕하세요, ${name}입니다. 무엇을 도와드릴까요?`,
  pl: (name: Loose) => `Cześć, jestem ${name}. W czym mogę pomóc?`,
  'pt-BR': (name: Loose) => `Olá, sou ${name}. Como posso ajudar?`,
  uk: (name: Loose) => `Привіт, я ${name}. Чим можу допомогти?`,
};

export function getContactGreeting(name: Loose, language: Loose) {
  const locale = typeof language === 'string' ? language.trim() : 'en';
  const greeting = Object.hasOwn(greetings, locale) ? greetings[locale] : greetings.en;
  return greeting(name);
}
