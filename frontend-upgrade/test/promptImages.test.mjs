import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const promptBar = readFileSync(join(root, 'src/components/PromptBar.tsx'), 'utf8');
const homeComposer = readFileSync(join(root, 'src/HomeComposer.tsx'), 'utf8');
const kovaWorkRun = readFileSync(join(root, 'src/KovaWorkRun.tsx'), 'utf8');
const promptBarCss = readFileSync(join(root, 'src/components/PromptBar.css'), 'utf8');
const kovaPromptCss = readFileSync(join(root, 'src/kova-prompt.css'), 'utf8');

test('PromptBar accepts image data via images prop and renders thumbnails with remove buttons', () => {
  // images prop declared in the interface
  assert.match(promptBar, /images\?: Record<string, \{ mediaType: string; dataBase64: string \}>;/);
  // chips branch on image data presence and mediaType
  assert.match(promptBar, /const image = getImage\?\.\(file\) \?\? images\?\.\[file\];/);
  assert.match(promptBar, /image && image\.mediaType\.startsWith\('image\/'\)/);
  // thumbnail renders as data URL img
  assert.match(promptBar, /src=\{`data:\$\{image\.mediaType\};base64,\$\{image\.dataBase64\}`\}/);
  assert.match(promptBar, /className="prompt-bar__chip-thumb"/);
  // remove button still detaches image attachments
  assert.match(promptBar, /if \(!next\.includes\(file\)\) latest\.current\.onDetach\?\.\(file\);/);
});

test('PromptBar supports drag-and-drop image upload onto the prompt field', () => {
  // dragover allows the drop
  assert.match(promptBar, /onDragOver=\{e => \{\s*e\.preventDefault\(\);\s*\}\}/);
  // drop handler extracts image files from dataTransfer
  assert.match(promptBar, /onDrop=\{e => \{\s*e\.preventDefault\(\);/);
  assert.match(promptBar, /e\.dataTransfer\?\.items/);
  assert.match(promptBar, /e\.dataTransfer\?\.files/);
  assert.match(promptBar, /item\.kind === 'file' && item\.type\.startsWith\('image\/'\)/);
  // dropped files flow through onPasteFile into attachments
  assert.match(promptBar, /Promise\.resolve\(latest\.current\.onPasteFile\(file\)\)\.then\(name => \{/);
});

test('HomeComposer passes pasted image data to PromptBar for thumbnail rendering', () => {
  // imagesRef holds PastedImage records keyed by attachment name
  assert.match(homeComposer, /const imagesRef = useRef\(new Map<string, PastedImage>\(\)\);/);
  // PromptBar receives converted image data
  assert.match(homeComposer, /images=\{Object\.fromEntries\(imagesRef\.current\)\}/);
  // detach clears the image map entry
  assert.match(homeComposer, /imagesRef\.current\.delete\(name\)/);
  // adding an image bumps state so PromptBar receives the new image map immediately
  assert.match(homeComposer, /setImagesRevision\(value => value \+ 1\)/);
});

test('KovaWorkRun renders attached image thumbnails inside sent user message bubbles', () => {
  // MessageTurn carries pasted images
  assert.match(kovaWorkRun, /images\?: Array<\{ mediaType: string; dataBase64: string \}>;/);
  // Each engine turn captures its own images, including queued prompts.
  assert.match(kovaWorkRun, /const followUp = \{ prompt, effort: engineEffort, images: pendingImages \}/);
  assert.match(kovaWorkRun, /sendInteractivePrompt\(next\.prompt, next\)/);
  assert.match(kovaWorkRun, /startedAt: Date\.now\(\), images \}\]/);
  // bubble renders thumbnails as data URLs
  assert.match(kovaWorkRun, /src=\{`data:\$\{img\.mediaType\};base64,\$\{img\.dataBase64\}`\}/);
  assert.match(kovaWorkRun, /className="kova-msg-thumb"/);
  // prompt text still rendered alongside thumbnails
  assert.match(kovaWorkRun, /className="kova-msg-text"/);
});

test('styles define image chip thumbnails and message bubble thumbs', () => {
  assert.match(promptBarCss, /\.prompt-bar__chip--image \{/);
  assert.match(promptBarCss, /\.prompt-bar__chip-thumb \{/);
  // the remove button is a small corner badge instead of covering the thumbnail
  assert.match(promptBarCss, /\.prompt-bar__chip--image \.prompt-bar__chip-x \{[\s\S]*?width: 13px;[\s\S]*?height: 13px;/);
  assert.match(kovaPromptCss, /\.kova-msg-thumb \{/);
});
