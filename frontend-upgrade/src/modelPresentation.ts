export { modelAuthMode } from './modelIdentity';
import { modelLogoName } from './modelIdentity';
import claudeLogo from './assets/model-logos/claude.svg?raw';
import openaiLogo from './assets/model-logos/openai.svg?raw';
import geminiLogo from './assets/model-logos/gemini.svg?raw';
import groqLogo from './assets/model-logos/groq.svg?raw';
import grokLogo from './assets/model-logos/grok.svg?raw';
import deepseekLogo from './assets/model-logos/deepseek.svg?raw';
import mistralLogo from './assets/model-logos/mistral.svg?raw';
import openrouterLogo from './assets/model-logos/openrouter.svg?raw';
import qwenLogo from './assets/model-logos/qwen.svg?raw';
import zhipuLogo from './assets/model-logos/zhipu.svg?raw';
import kimiLogo from './assets/model-logos/kimi.svg?raw';
import opencodeLogo from './assets/model-logos/opencode.svg?raw';

const logos: Record<string, string> = Object.fromEntries(
  Object.entries({ claude: claudeLogo, openai: openaiLogo, gemini: geminiLogo, groq: groqLogo, grok: grokLogo, deepseek: deepseekLogo, mistral: mistralLogo, openrouter: openrouterLogo, qwen: qwenLogo, zhipu: zhipuLogo, kimi: kimiLogo, opencode: opencodeLogo })
    .map(([name, svg]) => [name, `data:image/svg+xml,${encodeURIComponent(svg.replaceAll('currentColor', '#8995a8'))}`]),
);

export function modelLogo(key: string, name: string, group?: string): string | undefined {
  const logo = modelLogoName(key, name, group);
  return logo ? logos[logo] : undefined;
}
