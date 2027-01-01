'use client';

import { useMotionProfile } from '../PerformanceSettings';
import React, {
  isValidElement,
  useCallback,
  useId,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type SetStateAction
} from 'react';
import { animate, useMotionValue, useMotionValueEvent, useReducedMotion } from 'motion/react';
import { modelContextWindow } from '../engineRouting';
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react';
import {
  ArrowDown01Icon,
  Attachment01Icon,
  Calendar03Icon,
  Cancel01Icon,
  ChartLineData01Icon,
  File02Icon,
  Globe02Icon,
  Mail01Icon,
  Mic01Icon,
  PlusSignIcon,
  Search01Icon,
  Tick02Icon
} from '@hugeicons/core-free-icons';
import { modelAuthMode, modelLogo } from '../modelPresentation';
import { groupPickerModels, recentPickerKeys, rememberPickerKey, type ModelAuthMode } from '../modelIdentity';
import { RECENT_MODELS_STORAGE_KEY } from '../lastModel';
import type { ProviderCatalogStatus } from '../providersCatalog';
import { parsePromptToken, type PromptToken } from '../promptTokens';
import { capabilityChips, fetchProviderCapabilities, type ProviderCapabilities } from '../providersCapabilities';
import {
  groupAutocompleteRows,
  matchRepoFiles,
  type AutocompleteGroup
} from '../promptAutocomplete';
import { safeGetItem, safeSetItem } from '../storage';
import ImageAttachmentEditor, { type AttachmentImage } from '../ImageAttachmentEditor';
import GooeyNav from './GooeyNav';
import './PromptBar.css';

export interface PromptBarSource {
  key: string;
  name: string;
  description?: string;
  icon?: ReactNode | IconSvgElement;
  attach?: boolean;
  /** Repo-relative path for workspace files surfaced by `@path/` autocomplete. */
  repoPath?: string;
  /** Optional group label shown in the `@` menu (e.g. "Repo files"). */
  category?: string;
}

export interface PromptBarCommand {
  preview?: string;
  key: string;
  name: string;
  description?: string;
  /** Category header used to group `/` commands (e.g. Claude Code, ChatGPT/Codex, Navigation). */
  category?: string;
}

export interface PromptBarModel {
  key: string;
  name: string;
  tag?: string;
  group?: string;
  tier?: string;
  free?: boolean;
  efforts?: string[];
  /** Whether this choice can use repository tools or is direct completion only. */
  execution?: 'direct' | 'tools';
  icon?: ReactNode | IconSvgElement;
}

export interface PromptBarSendDetail {
  attachments: string[];
  model?: PromptBarModel;
  effort?: string;
}

export interface PromptBarProps {
  value?: string;
  onChange?: (value: string) => void;
  onStopDictate?: () => void;
  placeholder?: string;
  sources?: PromptBarSource[];
  onFileSearchChange?: (active: boolean) => void;
  commands?: PromptBarCommand[];
  models?: PromptBarModel[];
  modelStatus?: string;
  catalogStatuses?: ProviderCatalogStatus[];
  defaultModel?: string;
  efforts?: string[];
  defaultEffort?: string;
  effortInFooter?: boolean;
  permissionControl?: ReactNode;
  onModelChange?: (model: PromptBarModel) => void;
  onEffortChange?: (effort: string) => void;
  busy?: boolean;
  onSend?: (text: string, detail: PromptBarSendDetail) => void | boolean;
  onCommandSelect?: (command: PromptBarCommand) => boolean | void;
  onStop?: () => void;
  onQueue?: (text: string, detail: PromptBarSendDetail) => boolean;
  onSteer?: (text: string, detail: PromptBarSendDetail) => boolean;
  onAttach?: () => string | string[] | void | Promise<string | string[] | void>;
  onPasteFile?: (file: File) => string | void | Promise<string | void>;
  onDetach?: (file: string) => void;
  getImage?: (file: string) => AttachmentImage | undefined;
  onEditImage?: (file: string, image: AttachmentImage) => void;
  onDictate?: () => string | void | Promise<string | void>;
  background?: string;
  color?: string;
  menuBackground?: string;
  sparkColor?: string;
  sparkBoost?: number;
  width?: number;
  radius?: number;
  maxRows?: number;
  morphDuration?: number;
  squash?: number;
  tilt?: number;
  pressScale?: number;
  className?: string;
  onRecallLastPrompt?: () => void;
  images?: Record<string, { mediaType: string; dataBase64: string }>;
}

type Row = {
  preview?: string;
  key: string;
  name: string;
  description?: string;
  icon?: ReactNode | IconSvgElement;
  attach?: boolean;
  repoPath?: string;
  category?: string;
};
type Token = PromptToken;
type Latest = Pick<PromptBarProps, 'onSend' | 'onCommandSelect' | 'onStop' | 'onAttach' | 'onPasteFile' | 'onDetach' | 'onDictate' | 'onModelChange' | 'onEffortChange'>;

interface SendGlyphProps {
  busy: boolean;
  morphDuration: number;
  squash: number;
  tilt: number;
}

const ARROW_UP = [12, 4, 19, 11, 12.35, 4.35, 12.35, 20, 11.65, 20, 11.65, 4.35, 5, 11];
const SQUARE = [12, 6, 18, 6, 18, 12, 18, 18, 6, 18, 6, 12, 6, 6];
const EASE_IN_OUT: [number, number, number, number] = [0.77, 0, 0.175, 1];
const LINE = 22;
const LIGHT_DURATION = 340;

const DEFAULT_SOURCES: PromptBarSource[] = [
  {
    key: 'files',
    name: 'Photos & files',
    description: 'Upload from this device',
    icon: Attachment01Icon,
    attach: true
  },
  { key: 'web', name: 'Web search', description: 'Live results', icon: Globe02Icon },
  { key: 'sales', name: 'Sales data', description: 'Revenue and churn', icon: ChartLineData01Icon },
  { key: 'docs', name: 'Documents', description: 'Specs, notes, briefs', icon: File02Icon },
  { key: 'mail', name: 'Mail', description: 'Read and draft mail', icon: Mail01Icon },
  { key: 'calendar', name: 'Calendar', description: 'Events and availability', icon: Calendar03Icon }
];
const DEFAULT_COMMANDS: PromptBarCommand[] = [
  { key: 'summarize', name: '/summarize', description: 'Digest the thread so far' },
  { key: 'compare', name: '/compare', description: 'Two options side by side' },
  { key: 'draft', name: '/draft', description: 'Write a first version' },
  { key: 'explain', name: '/explain', description: 'A plain-language walkthrough' },
  { key: 'tasks', name: '/tasks', description: 'Turn this into a to-do list' }
];
const DEFAULT_MODELS: PromptBarModel[] = [
  { key: 'nova-3', name: 'Nova 3', tag: 'Flagship' },
  { key: 'nova-mini', name: 'Nova Mini', tag: 'Fast' },
  { key: 'nova-2', name: 'Nova 2', tag: 'Legacy' }
];
const DEFAULT_EFFORTS: string[] = [];

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const pathAt = (a: number[], b: number[], t: number) => {
  let d = '';
  for (let i = 0; i < a.length; i += 2) {
    d += `${i ? 'L' : 'M'}${mix(a[i], b[i], t).toFixed(2)} ${mix(a[i + 1], b[i + 1], t).toFixed(2)}`;
  }
  return `${d}Z`;
};

const renderIcon = (icon: ReactNode | IconSvgElement, size: number) =>
  isValidElement(icon) ? icon : <HugeiconsIcon icon={icon as IconSvgElement} size={size} strokeWidth={1.8} />;

const VERTEX = `#version 300 es
out vec2 uv;
void main(){
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 uv;
uniform float time;
uniform float power;
uniform vec3 accent;
out vec4 fragColor;

float grain(vec2 p) {
  return fract(52.982 * fract(dot(p, vec2(0.06711,0.00584))));
}

void main(){
  float t = time * 0.75;
  float x = uv.x;
  float y = uv.y;
  float edge = pow(abs(x * 2.0 - 1.0), 3.0);
  float z = y / (0.27 + edge * 0.5 + power * 0.10);
  float flute = fract(uv.x * 64.0 + y * (2.9 * x - 1.45)) - 0.5;
  float lens = flute / sqrt(0.35 - flute * flute);
  float a = x * 7.0 + 1.25 * sin(x * 3.2 + t) + 0.15 * lens;
  float v = z * 2.3 - a - 0.95 * sin(1.7 * a - t - z) + sin(t) * 2.2;
  float f = 0.5 + 0.5 * cos(v * 2.0);
  float shine = pow(f, 7.0) * (0.4 + 0.3 * cos(a + 1.6 * t));
  float light = 0.23 + f * 0.72 + shine + 0.085 * lens;
  light *= exp(-z * 1.72) * (1.4 + power * 0.84);
  float bloom = smoothstep(0.64, 2.1, light);
  vec3 c = mix(accent * vec3(0.58,0.32,0.9), accent, smoothstep(0.0,0.6,light));
  c = mix(c, vec3(0.88,0.82,1.0), bloom);
  float alpha = (1.0 - exp(-light * 1.35)) * (1.0 - smoothstep(0.18, 0.79, y));
  alpha *= 1.0 - 0.56 * smoothstep(0.055, 0.25, y);
  alpha += (grain(gl_FragCoord.xy)-0.5) * 0.12 * smoothstep(0.0,0.18,alpha);
  fragColor = vec4(c, clamp(alpha,0.0,1.0));
}`;

function SendGlyph({ busy, morphDuration, squash, tilt }: SendGlyphProps) {
  const reduce = useReducedMotion();
  const svgRef = useRef<SVGSVGElement>(null);
  const pathRef = useRef<SVGPathElement>(null);
  const dir = useRef(busy ? 1 : -1);
  const t = useMotionValue(busy ? 1 : 0);

  useEffect(() => {
    const target = busy ? 1 : 0;
    dir.current = busy ? 1 : -1;
    if (t.get() === target) return undefined;
    const controls = animate(
      t,
      target,
      reduce ? { duration: 0 } : { duration: morphDuration / 1000, ease: EASE_IN_OUT }
    );
    return () => controls.stop();
  }, [busy, morphDuration, reduce, t]);

  useMotionValueEvent(t, 'change', v => {
    pathRef.current?.setAttribute('d', pathAt(ARROW_UP, SQUARE, v));
    const goo = reduce ? 0 : Math.sin(v * Math.PI);
    const sx = 1 - squash * goo;
    if (svgRef.current) {
      svgRef.current.style.transform = goo ? `rotate(${dir.current * tilt * goo}deg) scale(${sx}, ${1 / sx})` : '';
    }
  });

  return (
    <svg
      ref={svgRef}
      className="prompt-bar__glyph"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
    >
      <path ref={pathRef} d={pathAt(ARROW_UP, SQUARE, t.get())} />
    </svg>
  );
}

export function EffortSelector({ efforts, index, onChange, onClose }: {
  efforts: string[];
  index: number;
  onChange: (index: number) => void;
  onClose: () => void;
}) {
  const profile = useMotionProfile();
  return (
    <div className="prompt-bar__effort-frame" onKeyDown={event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    }}>
      {profile === 'Efficiency' ? <select aria-label="Reasoning effort" value={index} onChange={e => onChange(e.target.selectedIndex)}>
        {efforts.map((name, i) => <option key={name} value={i}>{name}</option>)}
      </select> : <GooeyNav items={efforts.map(label => ({ label }))} activeIndex={index}
        onChange={onChange} radio theme="dark" size="md" frame
        particleCount={profile === 'Quality' ? 15 : 5} spread={56} animationTime={profile === 'Quality' ? 600 : 300} timeVariance={300}
        gooeyness={0.5} wobble={0.5} hoverEffect={profile === 'Quality'} />}
    </div>
  );
}

const PromptBar: React.FC<PromptBarProps> = ({
  value,
  onChange,
  onStopDictate,
  placeholder = 'Ask anything',
  sources = DEFAULT_SOURCES,
  onFileSearchChange,
  commands = DEFAULT_COMMANDS,
  models = DEFAULT_MODELS,
  modelStatus,
  catalogStatuses = [],
  defaultModel = '',
  efforts: fallbackEfforts = DEFAULT_EFFORTS,
  defaultEffort = '',
  effortInFooter = false,
  permissionControl,
  onModelChange,
  onEffortChange,
  busy = false,
  onSend,
  onCommandSelect,
  onStop,
  onQueue,
  onSteer,
  onAttach,
  onPasteFile,
  onDetach,
  getImage,
  onEditImage,
  onRecallLastPrompt,
  images,
  onDictate,
  background = '#19191b',
  color = '#fafafa',
  menuBackground = '#19191b',
  sparkColor = '#905bff',
  sparkBoost = 1,
  width = 448,
  radius = 22,
  maxRows = 5,
  morphDuration = 240,
  squash = 0.12,
  tilt = 8,
  pressScale = 0.96,
  className = ''
}) => {
  const reduce = useReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const glowRef = useRef<HTMLSpanElement>(null);
  const lightRef = useRef<HTMLCanvasElement>(null);
  const charge = useRef(0);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const lastOpen = useRef<string | null>(null);
  const dictation = useRef(0);
  const latest = useRef<Latest>({});
  latest.current = { onSend, onCommandSelect, onStop, onAttach, onPasteFile, onDetach, onDictate, onModelChange, onEffortChange };

  const [localDraft, setLocalDraft] = useState('');
  const draft = value ?? localDraft;
  const setDraft = (next: SetStateAction<string>) => {
    const text = typeof next === 'function' ? next(draft) : next;
    if (onChange) onChange(text);
    else setLocalDraft(text);
  };
  const [attachments, setAttachments] = useState<string[]>([]);
  const [editingImage, setEditingImage] = useState<{ name: string; image: AttachmentImage } | null>(null);
  const [modelKey, setModelKey] = useState(defaultModel);
  useEffect(() => {
    if (defaultModel) setModelKey(defaultModel);
  }, [defaultModel]);
  const [plusOpen, setPlusOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const modelOptionRef = useRef<HTMLButtonElement>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [capabilities, setCapabilities] = useState<Record<string, ProviderCapabilities>>({});
  const [modelMode, setModelMode] = useState<ModelAuthMode>('api');
  const [modelProviderId, setModelProviderId] = useState<string>();
  const [activeModelIndex, setActiveModelIndex] = useState<number>();
  const [recentModelKeys, setRecentModelKeys] = useState<string[]>(() => {
    try {
      const raw = safeGetItem(RECENT_MODELS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, 8) : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    void fetchProviderCapabilities().then(setCapabilities);
  }, []);
  const [effortOpen, setEffortOpen] = useState(false);
  const model: PromptBarModel = models.find(m => m.key === modelKey) ?? { key: modelKey || '', name: modelKey || 'Select a model', efforts: [] };
  const selectedModelLogo = model && modelLogo(model.key, model.name, model.group);
  const efforts = model?.efforts ?? fallbackEfforts;
  const [selection, setEffortIndex] = useState<{ key: string; index: number } | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [listening, setListening] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [focused, setFocused] = useState(false);
  const [sending, setSending] = useState(false);
  const [effortDir, setEffortDir] = useState<'up' | 'down'>('up');
  const fieldRef = useRef<HTMLDivElement>(null);
  const sendTimer = useRef<number | null>(null);
  const pulseTimer = useRef<number | null>(null);

  const triggerPulse = useCallback(() => {
    const el = fieldRef.current;
    if (!el || reduce) return;
    el.removeAttribute('data-pulse');
    void el.offsetWidth;
    el.setAttribute('data-pulse', '');
    if (pulseTimer.current) window.clearTimeout(pulseTimer.current);
    pulseTimer.current = window.setTimeout(() => {
      el.removeAttribute('data-pulse');
    }, 520);
  }, [reduce]);

  useEffect(() => () => {
    if (sendTimer.current) window.clearTimeout(sendTimer.current);
    if (pulseTimer.current) window.clearTimeout(pulseTimer.current);
  }, []);

  const menuId = useId();
  const token = dismissed || modelOpen || effortOpen ? null : parsePromptToken(draft, caret);
  const open = plusOpen
    ? 'at'
    : (token?.kind ?? (modelOpen ? 'model' : effortOpen && efforts.length ? 'effort' : null));
  useLayoutEffect(() => {
    if (open !== 'model' && open !== 'at') return;
    const menu = menuRef.current;
    const root = rootRef.current;
    if (!menu || !root) return;
    const viewport = window.visualViewport;
    const header = root.closest('.astra-app')?.querySelector('.astra-header');
    const fitMenu = () => {
      const anchor = root.getBoundingClientRect();
      const viewportTop = viewport?.offsetTop ?? 0;
      const top = Math.max(viewportTop, header?.getBoundingClientRect().bottom ?? 0);
      const bottom = viewportTop + (viewport?.height ?? window.innerHeight);
      const anchorTop = Math.min(bottom, anchor.top);
      const anchorBottom = Math.max(top, anchor.bottom);
      const above = anchorTop - top - 18;
      const below = bottom - anchorBottom - 18;
      const placeBelow = above < 220 && below > above;
      menu.toggleAttribute('data-below', placeBelow);
      menu.style.setProperty('--pb-menu-room', `${Math.max(0, placeBelow ? below : above)}px`);
      menu.style.setProperty('--pb-menu-gap', `${7 + (placeBelow ? anchorBottom - anchor.bottom : anchor.top - anchorTop)}px`);
    };
    fitMenu();
    const target = window.matchMedia('(pointer: coarse)').matches ? 'input:checked' : '.prompt-bar__search';
    menu.querySelector<HTMLInputElement>(target)?.focus({ preventScroll: true });
    window.addEventListener('resize', fitMenu);
    window.addEventListener('scroll', fitMenu, true);
    viewport?.addEventListener('resize', fitMenu);
    viewport?.addEventListener('scroll', fitMenu);
    return () => {
      window.removeEventListener('resize', fitMenu);
      window.removeEventListener('scroll', fitMenu, true);
      viewport?.removeEventListener('resize', fitMenu);
      viewport?.removeEventListener('scroll', fitMenu);
    };
  }, [open]);

  const query = plusOpen ? '' : (token?.query ?? '');
  const searchingFiles = open === 'at' && query.trim().length > 0;
  useEffect(() => { onFileSearchChange?.(searchingFiles); }, [onFileSearchChange, searchingFiles]);
  const atGrouped = useMemo<{ rows: Row[]; groups: AutocompleteGroup<Row>[] }>(() => {
    if (open !== 'at') return { rows: [], groups: [] };
    const q = query.trim().toLowerCase();
    const general: Row[] = sources
      .filter(s => !s.repoPath && s.name.toLowerCase().includes(q))
      .map(s => ({ ...s, category: 'Sources' }));
    const repoPool = sources.filter(s => s.repoPath);
    if (!q || repoPool.length === 0) {
      return groupAutocompleteRows(general, ['Sources'], 'Sources');
    }
    const byPath = new Map(repoPool.map(s => [s.repoPath as string, s]));
    const repoRows: Row[] = matchRepoFiles([...byPath.keys()], q, 40).map(path => ({
      ...(byPath.get(path) as PromptBarSource),
      category: 'Repo files',
    }));
    return groupAutocompleteRows([...general, ...repoRows], ['Sources', 'Repo files'], 'Sources');
  }, [open, query, sources]);
  const slashGrouped = useMemo<{ rows: Row[]; groups: AutocompleteGroup<Row>[] }>(() => {
    if (open !== 'slash') return { rows: [], groups: [] };
    const filtered = commands
      .filter(c => c.name.replace(/^\//, '').toLowerCase().includes(query))
      .sort((a, b) => {
        const ap = a.name.replace(/^\//, '').toLowerCase().startsWith(query) ? 0 : 1;
        const bp = b.name.replace(/^\//, '').toLowerCase().startsWith(query) ? 0 : 1;
        return ap - bp;
      });
    return groupAutocompleteRows<Row>(filtered);
  }, [open, query, commands]);
  const list = useMemo<Row[]>(() => {
    if (open === 'at') return atGrouped.rows;
    if (open === 'slash') return slashGrouped.rows;
    return [];
  }, [open, atGrouped, slashGrouped]);
  const optionGroups: AutocompleteGroup<Row>[] =
    open === 'slash' ? slashGrouped.groups : open === 'at' ? atGrouped.groups : [];

  const modelGroups = useMemo(() => {
    if (open !== 'model') return [];
    const groups = groupPickerModels(models, modelMode, modelSearch);
    if (modelSearch.trim()) return groups;
    const recent = recentPickerKeys(recentModelKeys, models, modelMode)
      .map(key => models.find(row => row.key === key && modelAuthMode(row.key, row.group, row.execution) === modelMode))
      .filter((row): row is PromptBarModel => Boolean(row));
    if (recent.length) groups.unshift({ id: 'recent', label: 'Recent', brand: '', models: recent });
    return groups;
  }, [open, modelSearch, modelMode, recentModelKeys, models]);
  const modelGroup = modelGroups.find(group => group.id === modelProviderId)
    ?? modelGroups.find(group => group.models.some(row => row.key === model?.key))
    ?? modelGroups[0];
  const modelList = modelGroup?.models ?? [];
  const catalogWarnings = catalogStatuses
    .filter(status => !status.ok || status.truncated)
    .filter(status => modelAuthMode(status.providerId, status.providerLabel) === modelMode);
  const selectedWarning = catalogWarnings.find(status => status.providerId === modelGroup?.brand);
  const unlistedWarnings = catalogWarnings.filter(status => !modelGroups.some(group => group.brand === status.providerId));
  const defaultModelIndex = modelList.findIndex(row => row.key === model?.key);
  const modelCursor = Math.max(0, Math.min(activeModelIndex ?? defaultModelIndex, modelList.length - 1));
  const modelOptionId = modelList.length ? `${menuId}-model-${modelCursor}` : undefined;
  const cursor = Math.min(active, Math.max(0, list.length - 1));
  const canSend = draft.trim().length > 0 || attachments.length > 0;
  const armed = busy || canSend;
  const effortIndex = Math.min(selection?.key === model?.key ? selection.index : Math.max(0, efforts.indexOf(defaultEffort)), Math.max(0, efforts.length - 1));
  const level = efforts[effortIndex] ?? '';
  const maxed = efforts.length > 1 && effortIndex === efforts.length - 1;

  const [illuminated, setIlluminated] = useState(maxed);
  useEffect(() => {
    if (illuminated === maxed) return;
    if (maxed || reduce) {
      setIlluminated(maxed);
      return;
    }
    const timer = setTimeout(() => setIlluminated(false), LIGHT_DURATION);
    return () => clearTimeout(timer);
  }, [illuminated, maxed, reduce]);

  const focusInput = () => inputRef.current?.focus({ preventScroll: true });
  const closeMenus = useCallback(() => {
    setPlusOpen(false);
    setModelOpen(false);
    setEffortOpen(false);
  }, []);

  useLayoutEffect(() => {
    if (open === 'effort') {
      rootRef.current?.querySelector<HTMLInputElement>('.prompt-bar__effort-nav input:checked')?.focus({ preventScroll: true });
      return;
    }
    const glow = glowRef.current;
    if (!glow || !open) return;
    rowRefs.current.length = list.length;
    const row = rowRefs.current[cursor];
    if (!row) {
      glow.style.opacity = '0';
      return;
    }
    const fresh = lastOpen.current !== open;
    lastOpen.current = open;
    if (fresh) glow.style.transition = 'none';
    const menu = menuRef.current;
    if (menu) {
      const group = row.parentElement;
      const header = group?.querySelector<HTMLElement>('.prompt-bar__group-label');
      const firstRow = group?.querySelector<HTMLElement>('.prompt-bar__row');
      const top = header && row === firstRow ? header.offsetTop : row.offsetTop;
      if (top < menu.scrollTop) menu.scrollTop = top;
      if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight)
        menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight;
    }
    glow.style.top = `${row.offsetTop}px`;
    glow.style.height = `${row.offsetHeight}px`;
    glow.style.opacity = '1';
    if (fresh) {
      void glow.offsetHeight;
      glow.style.transition = '';
    }
  }, [open, cursor, list]);
  useLayoutEffect(() => {
    const row = modelOptionRef.current;
    const scroll = row?.parentElement;
    if (!row || !scroll) return;
    if (row.offsetTop < scroll.scrollTop) scroll.scrollTop = row.offsetTop;
    if (row.offsetTop + row.offsetHeight > scroll.scrollTop + scroll.clientHeight) {
      scroll.scrollTop = row.offsetTop + row.offsetHeight - scroll.clientHeight;
    }
  }, [modelList[modelCursor]?.key, modelGroup?.id]);

  useLayoutEffect(() => {
    if (!modelGroup) return;
    const provider = menuRef.current?.querySelector('.prompt-bar__provider:has(input:checked)');
    const scroll = provider?.parentElement;
    if (!provider || !scroll) return;
    const row = provider.getBoundingClientRect();
    const bounds = scroll.getBoundingClientRect();
    if (row.top < bounds.top) scroll.scrollTop += row.top - bounds.top;
    if (row.bottom > bounds.bottom) scroll.scrollTop += row.bottom - bounds.bottom;
    if (row.left < bounds.left) scroll.scrollLeft += row.left - bounds.left;
    if (row.right > bounds.right) scroll.scrollLeft += row.right - bounds.right;
  }, [modelGroup?.id]);
  useEffect(() => {
    if (!open) lastOpen.current = null;
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: globalThis.PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        closeMenus();
        setDismissed(true);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open, closeMenus]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = '0px';
    const max = LINE * maxRows;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [draft, maxRows]);

  useEffect(
    () => () => {
      dictation.current += 1;
    },
    []
  );

  useEffect(() => {
    const canvas = lightRef.current;
    if (!canvas || !illuminated || sparkBoost <= 0) return;
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false, depth: false });
    if (!gl) return;
    const still = reduce || sparkBoost <= 0;
    let frame = 0;
    let last = 0;
    let t = 0;
    let energy = 0;
    let visible = false;
    let program: WebGLProgram | null = null;
    let time: WebGLUniformLocation | null = null;
    let power: WebGLUniformLocation | null = null;
    charge.current = still ? 0 : 1;

    const draw = (now: number) => {
      const dt = last ? Math.min((now - last) / 1000, 0.05) : 0;
      last = now;
      charge.current *= Math.exp(-3.2 * dt);
      energy += (charge.current - energy) * (1 - Math.exp(-12 * dt));
      t += dt * (0.52 + energy * 0.82);
      gl.uniform1f(time, t);
      gl.uniform1f(power, energy);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!still && (charge.current > 0.005 || energy > 0.005)) {
        frame = requestAnimationFrame(draw);
      }
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      last = 0;
      if (visible && program) draw(performance.now());
    };
    const init = () => {
      const next = gl.createProgram();
      if (!next) return;
      const attach = (type: number, source: string) => {
        const shader = gl.createShader(type);
        if (!shader) return;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(next, shader);
        gl.deleteShader(shader);
      };
      attach(gl.VERTEX_SHADER, VERTEX);
      attach(gl.FRAGMENT_SHADER, FRAGMENT);
      gl.linkProgram(next);
      if (!gl.getProgramParameter(next, gl.LINK_STATUS)) {
        gl.deleteProgram(next);
        return;
      }
      program = next;
      gl.useProgram(program);
      time = gl.getUniformLocation(program, 'time');
      power = gl.getUniformLocation(program, 'power');
      const rgb = getComputedStyle(canvas).color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      const [r, g, b] = rgb ? rgb.slice(1).map(Number) : [144, 91, 255];
      gl.uniform3f(gl.getUniformLocation(program, 'accent'), r / 255, g / 255, b / 255);
      sync();
    };
    const lost = (event: Event) => {
      event.preventDefault();
      cancelAnimationFrame(frame);
      program = null;
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(canvas);
    canvas.addEventListener('webglcontextlost', lost);
    canvas.addEventListener('webglcontextrestored', init);
    init();
    return () => {
      observer.disconnect();
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', init);
      cancelAnimationFrame(frame);
      gl.useProgram(null);
      gl.deleteProgram(program);
    };
  }, [illuminated, reduce, sparkBoost, sparkColor]);

  const setEffort = (i: number) => {
    const next = Math.max(0, Math.min(efforts.length - 1, i));
    if (next === effortIndex) return;
    setEffortDir(next > effortIndex ? 'up' : 'down');
    setEffortIndex({ key: model?.key ?? '', index: next });
    triggerPulse();
    latest.current.onEffortChange?.(efforts[next]);
  };
  const pickModel = (row: PromptBarModel) => {
    setModelKey(row.key);
    setEffortIndex(null);
    setModelOpen(false);
    setModelSearch('');
    setRecentModelKeys(prev => {
      const next = rememberPickerKey(row.key, prev, models);
      safeSetItem(RECENT_MODELS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
    triggerPulse();
    latest.current.onModelChange?.(row);
    focusInput();
  };

  const pick = (row: Row, autocompleteOnly = false) => {
    const head = token ? draft.slice(0, token.start) : draft;
    const tail = token ? draft.slice(token.end) : '';
    if (open === 'slash' && !autocompleteOnly && latest.current.onCommandSelect?.(row)) {
      const cleaned = `${head}${tail}`.replace(/\s{2,}/g, ' ').trim();
      setDraft(cleaned);
      setCaret(null);
      setPlusOpen(false);
      setDismissed(true);
      triggerPulse();
      focusInput();
      return;
    }
    if (row.attach) {
      setDraft(`${head}${tail}`);
      setCaret(head.length);
      Promise.resolve(latest.current.onAttach?.()).then(files => {
        if (!files) return;
        setAttachments(a => [...a, ...(Array.isArray(files) ? files : [files])]);
        triggerPulse();
      });
    } else if (open === 'at') {
      const needsLeadingSpace = head.length > 0 && !/\s$/.test(head);
      const inserted = `${needsLeadingSpace ? ' ' : ''}@${row.name} `;
      setDraft(`${head}${inserted}${tail}`);
      setCaret(head.length + inserted.length);
      triggerPulse();
    } else {
      const inserted = `${row.name} `;
      setDraft(`${head}${inserted}${tail}`);
      setCaret(head.length + inserted.length);
      triggerPulse();
    }
    setPlusOpen(false);
    setDismissed(false);
    focusInput();
  };

  const onModelKey = (event: KeyboardEvent<HTMLInputElement | HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || !modelList.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const start = activeModelIndex === undefined && defaultModelIndex < 0 ? (step > 0 ? -1 : 0) : modelCursor;
      setActiveModelIndex((start + step + modelList.length) % modelList.length);
    } else if (event.key === 'Enter' || (event.currentTarget.tagName !== 'INPUT' && event.key === ' ')) {
      event.preventDefault();
      pickModel(modelList[modelCursor]);
    } else if (event.currentTarget.tagName !== 'INPUT' && (event.key === 'Home' || event.key === 'End')) {
      event.preventDefault();
      setActiveModelIndex(event.key === 'Home' ? 0 : modelList.length - 1);
    }
  };

  const send = () => {
    if (!canSend) return;
    const submit = busy ? onQueue : latest.current.onSend;
    if (!submit || submit(draft.trim(), { attachments, model, effort: level }) === false) return;
    if (!reduce) {
      setSending(true);
      if (sendTimer.current) window.clearTimeout(sendTimer.current);
      sendTimer.current = window.setTimeout(() => setSending(false), 420);
      triggerPulse();
    }
    if (value === undefined) setDraft('');
    setAttachments([]);
    setDismissed(false);
    closeMenus();
    focusInput();
  };

  const toggleListen = () => {
    closeMenus();
    setDismissed(true);
    if (listening) {
      if (onStopDictate) onStopDictate();
      else dictation.current += 1;
      setListening(false);
      return;
    }
    const seq = ++dictation.current;
    setListening(true);
    Promise.resolve(latest.current.onDictate?.()).then(
      text => {
        if (seq !== dictation.current) return;
        setListening(false);
        if (text) setDraft(d => (d.trim() ? `${d.trimEnd()} ${text}` : text));
        focusInput();
      },
      () => {
        if (seq === dictation.current) setListening(false);
      }
    );
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    // --- Open menus / pills navigation takes precedence when list is open ---
    if (open && list.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((cursor + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length);
        return;
      }
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        setActive(e.key === 'Home' ? 0 : list.length - 1);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault();
        pick(list[cursor], e.key === 'Tab');
        return;
      }
    }

    // --- Ctrl/Cmd+Enter force-sends from anywhere in the prompt box ---
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === 'Enter') {
      e.preventDefault();
      send();
      return;
    }

    // --- Shift+Enter inserts a newline (textarea default; do not preventDefault) ---
    if (e.key === 'Enter' && e.shiftKey) return;

    // --- Enter sends (when not Shift+Enter) ---
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
      return;
    }

    // --- Multi-item prompt history / single-item recall (empty prompt) ---
    if (!open && !(value ?? '').trim()) {
      if (e.key === 'ArrowUp' && onRecallLastPrompt) {
        e.preventDefault();
        onRecallLastPrompt();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        return;
      }
    }

    // --- Backspace on empty prompt (or at index 0 with no selection) removes last attached file/context chip ---
    if (e.key === 'Backspace') {
      const input = inputRef.current;
      if (input && input.selectionStart === 0 && input.selectionEnd === 0 && !draft?.trim()) {
        if (attachments.length > 0) {
          e.preventDefault();
          setAttachments(prev => prev.slice(0, -1));
        }
      }
    }

    // --- Tab inserts 2 spaces when inside a fenced code block and menus are closed ---
    if (e.key === 'Tab' && !e.shiftKey && !open) {
      const codeBlockCount = (draft?.slice(0, inputRef.current?.selectionStart ?? 0)?.match(/```/g) ?? []).length;
      if (codeBlockCount % 2 === 1) {
        e.preventDefault();
        const start = inputRef.current?.selectionStart ?? 0;
        const end = inputRef.current?.selectionEnd ?? start;
        const before = draft?.slice(0, start) ?? '';
        const after = draft?.slice(end) ?? '';
        setDraft(`${before}  ${after}`);
        requestAnimationFrame(() => inputRef.current?.setSelectionRange(start + 2, start + 2));
        return;
      }
    }

    // --- Escape closes open popovers first, then stops active generation ---
    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(true);
        closeMenus();
      } else if (busy && latest.current.onStop) {
        // Nothing open: stop active generation
        e.preventDefault();
        e.stopPropagation();
        latest.current.onStop();
      }
      return;
    }
  };

  const down = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !armed) return;
    setPressed(true);
  };
  const up = () => setPressed(false);

  return (
    <>
    <div
      ref={rootRef}
      onFocus={() => setFocused(true)}
      onBlur={e => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) {
          closeMenus();
          setDismissed(true);
        }
        if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget)) {
          setFocused(false);
        }
      }}
      className={`prompt-bar${className ? ` ${className}` : ''}`}
      data-busy={busy ? '' : undefined}
      data-focused={focused || open ? '' : undefined}
      data-sending={sending ? '' : undefined}
      data-listening={listening ? '' : undefined}
      data-armed={armed ? '' : undefined}
      style={
        {
          '--pb-bg': background,
          '--pb-ink': color,
          '--pb-menu': menuBackground,
          '--pb-w': `${width}px`,
          '--pb-radius': `${radius}px`,
          '--pb-spark': sparkColor,
          '--pb-accent': maxed ? 'color-mix(in srgb, var(--pb-spark) 62%, var(--pb-ink))' : color,
          '--pb-fade': `${LIGHT_DURATION}ms cubic-bezier(0.32, 0, 0.18, 1)`,
          '--pb-fill':
            'linear-gradient(110deg, color-mix(in srgb, var(--pb-spark) 72%, #221153), var(--pb-spark) 40%, color-mix(in srgb, var(--pb-spark) 75%, white) 60%, var(--pb-spark) 75%, color-mix(in srgb, var(--pb-spark) 68%, #221153))',
          '--pb-press': pressScale
        } as CSSProperties
      }
    >
      {open ? (
        <div
          className="prompt-bar__menu"
          ref={menuRef}
          key={open}
          id={menuId}
          role={open === 'effort' || open === 'model' ? 'dialog' : list.length ? 'listbox' : 'status'}
          aria-label={
            open === 'at' ? 'Sources' : open === 'slash' ? 'Commands' : open === 'model' ? 'Models' : 'Effort'
          }
          data-kind={open}
          onKeyDown={open === 'model' ? event => {
            if (event.key === 'Tab') event.stopPropagation();
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            setModelOpen(false);
            modelTriggerRef.current?.focus({ preventScroll: true });
          } : undefined}
        >
          {open === 'effort' ? (
            <EffortSelector efforts={efforts} index={effortIndex} onChange={setEffort} onClose={() => {
              setEffortOpen(false);
              rootRef.current?.querySelector<HTMLButtonElement>('.prompt-bar__pick--effort')?.focus({ preventScroll: true });
            }} />
          ) : open === 'model' ? (
            <div className="prompt-bar__model-panel">
              <div className="prompt-bar__model-header">
                <div className="prompt-bar__auth-tabs" role="radiogroup" aria-label="Model access method">
                  {(['subscription', 'api'] as const).map(mode => (
                    <label key={mode}>
                      <input type="radio" name={`${menuId}-access`} checked={modelMode === mode}
                        onChange={() => {
                          setModelMode(mode);
                          setModelProviderId(undefined);
                          setActiveModelIndex(undefined);
                          setModelSearch('');
                        }} />
                      <span>{mode === 'subscription' ? 'Subscription' : 'API key'}</span>
                    </label>
                  ))}
                </div>
                <label className="prompt-bar__search-wrap">
                  <HugeiconsIcon icon={Search01Icon} size={16} strokeWidth={1.7} aria-hidden="true" />
                  <input
                    type="text"
                    className="prompt-bar__search"
                    placeholder="Search models"
                    aria-label="Search models"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded="true"
                    aria-controls={`${menuId}-models`}
                    aria-activedescendant={modelOptionId}
                    value={modelSearch}
                    onChange={e => { setModelSearch(e.target.value); setActiveModelIndex(undefined); }}
                    onKeyDown={onModelKey}
                  />
                </label>
              </div>
              {modelStatus && <p className="prompt-bar__model-status" role="status">{modelStatus}</p>}
              <div className="prompt-bar__model-columns">
                {modelGroups.length > 0 && (
                  <div className="prompt-bar__providers" role="radiogroup" aria-label="Model providers">
                    {modelGroups.map(group => {
                      const logo = modelLogo(group.brand, group.label);
                      const cap = capabilities[group.brand?.toLowerCase()];
                      const chips = cap ? capabilityChips(cap) : [];
                      return (
                        <label key={group.id} className="prompt-bar__provider" title={group.label}>
                          <input type="radio" name={`${menuId}-providers`} checked={group.id === modelGroup?.id}
                            onChange={() => { setModelProviderId(group.id); setActiveModelIndex(undefined); }} />
                          <span className="prompt-bar__model-glyph" aria-hidden="true">
                            {logo ? <img className="prompt-bar__brand-mark" src={logo} alt="" /> : group.label.charAt(0).toUpperCase()}
                          </span>
                          <span className="prompt-bar__row-name">{group.label}</span>
                          {catalogWarnings.some(status => status.providerId === group.brand) && (
                            <span className="prompt-bar__provider-warning">Catalog warning</span>
                          )}
                          {chips.length > 0 && (
                            <span className="prompt-bar__cap-chips">
                              {chips.map((chip: string, i: number) => (
                                <span key={chip} className="prompt-bar__cap-chip">{chip}</span>
                              ))}
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}
                <div className="prompt-bar__model-scroll" role="listbox" id={`${menuId}-models`}
                  aria-label={modelGroup ? `${modelGroup.label} models` : 'Models'}
                  aria-activedescendant={modelOptionId} tabIndex={modelList.length ? 0 : -1} onKeyDown={onModelKey}>
                  {modelList.map((row, i) => {
                    const selected = row.key === model?.key;
                    const logo = modelLogo(row.key, row.name, row.group);
                    return (
                      <button
                        key={row.key}
                        ref={i === modelCursor ? modelOptionRef : undefined}
                        id={`${menuId}-model-${i}`}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={selected}
                        aria-description={row.execution === 'direct' ? 'Direct completion · no tools' : undefined}
                        className="prompt-bar__row prompt-bar__model-row"
                        data-current={i === modelCursor ? '' : undefined}
                        title={row.name}
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => pickModel(row)}
                      >
                        <span className="prompt-bar__model-glyph" aria-hidden="true">
                          {row.icon ? renderIcon(row.icon, 16) : logo ? <img className="prompt-bar__brand-mark" src={logo} alt="" /> : row.name.charAt(0).toUpperCase()}
                        </span>
                        <span className="prompt-bar__row-name">{row.name}</span>
                        {row.execution === 'direct' && (
                          <span className="prompt-bar__row-mode" data-mode="direct" aria-hidden="true">Direct</span>
                        )}
                        {row.tier ? <span className="prompt-bar__row-tier">{row.tier}</span> : null}
                        {row.free ? <span className="prompt-bar__row-free">Free</span> : null}
                        {!row.tier && !row.free && row.tag ? <span className="prompt-bar__row-tier">{row.tag}</span> : null}
                        {(() => {
                          const win = modelContextWindow(row.key, row.group);
                          if (!win) return null;
                          const label = win >= 1_000_000 ? `${Math.round(win / 1_000_000)}M` : `${Math.round(win / 1000)}K`;
                          return <span className="prompt-bar__row-tier" title={`Context window: ${win.toLocaleString()} tokens`}>{label}</span>;
                        })()}
                        <span className="prompt-bar__row-check" data-on={selected ? '' : undefined} aria-hidden="true">
                          <HugeiconsIcon icon={Tick02Icon} size={16} strokeWidth={2.5} />
                        </span>
                      </button>
                    );
                  })}
                </div>
                {modelList.length === 0 && (
                  <div className="prompt-bar__empty" role="status">
                    {modelSearch.trim() ? `No models match “${modelSearch.trim()}”` : 'No models available for this access method'}
                  </div>
                )}
              </div>
              {selectedWarning && (
                <p className="prompt-bar__model-status" role="status">
                  {selectedWarning.providerLabel} · {selectedWarning.ok
                    ? `Model list capped at ${selectedWarning.modelCount}.`
                    : selectedWarning.error?.trim() || 'Model list unavailable.'}
                </p>
              )}
              {unlistedWarnings.length > 0 && !modelSearch.trim() && (
                <div className="prompt-bar__model-status" role="status">
                  {unlistedWarnings.map(status => (
                    <p key={status.providerId}>{status.providerLabel} · {status.ok
                      ? `Model list capped at ${status.modelCount}.`
                      : status.error?.trim() || 'Model list unavailable.'}</p>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              <span ref={glowRef} className="prompt-bar__glow" aria-hidden="true" />
              {optionGroups.map(group => (
                <div
                  key={group.key}
                  className="prompt-bar__group"
                  role="group"
                  aria-label={group.label}
                >
                  <div className="prompt-bar__group-label" aria-hidden="true">{group.label}</div>
                  {group.rows.map(({ row, flatIndex: i }) => (
                    <button
                      key={row.key}
                      ref={el => {
                        rowRefs.current[i] = el;
                      }}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      id={`${menuId}-${i}`}
                      aria-selected={i === cursor}
                      className="prompt-bar__row"
                      style={{ '--pb-i': Math.min(i, 8) } as CSSProperties}
                      onMouseDown={e => e.preventDefault()}
                      onPointerMove={e => {
                        if (e.pointerType === 'mouse') setActive(i);
                      }}
                      onClick={() => pick(row)}
                    >
                      {open === 'at' ? <span className="prompt-bar__row-icon">{renderIcon(row.icon, 15)}</span> : null}
                      <span className="prompt-bar__row-name">{row.name}</span>
                      {row.description ? <span className="prompt-bar__row-desc">{row.description}</span> : null}
                      {i === cursor && row.preview && <span className="prompt-bar__row-desc" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 100, overflow: 'auto' }}>{row.preview}</span>}
                    </button>
                  ))}
                </div>
              ))}
              {list.length === 0 ? <div className="prompt-bar__empty">No matches for “{query}”</div> : null}
            </>
          )}
        </div>
      ) : null}

      <div
        ref={fieldRef}
        className="prompt-bar__field"
        role="presentation"
        onDragOver={e => {
          e.preventDefault();
        }}
        onDrop={e => {
          e.preventDefault();
          const pasted: File[] = [];
          const items = e.dataTransfer?.items;
          if (items) {
            for (const item of Array.from(items)) {
              if (item.kind === 'file' && item.type.startsWith('image/')) {
                const file = item.getAsFile();
                if (file) pasted.push(file);
              }
            }
          }
          if (pasted.length === 0 && e.dataTransfer?.files) {
            for (const file of Array.from(e.dataTransfer.files)) {
              if (file.type.startsWith('image/')) pasted.push(file);
            }
          }
          if (pasted.length === 0 || !latest.current.onPasteFile) return;
          for (const file of pasted) {
            Promise.resolve(latest.current.onPasteFile(file)).then(name => {
              if (typeof name === 'string' && name) {
                setAttachments(a => (a.includes(name) ? a : [...a, name]));
              }
            }).catch(() => {});
          }
        }}
        onPointerDown={e => {
          if (e.target === e.currentTarget || e.target === inputRef.current) closeMenus();
        }}
        onClick={e => {
          if (!(e.target as Element).closest('button')) focusInput();
        }}
      >
        <canvas
          ref={lightRef}
          width={896}
          height={200}
          className="prompt-bar__light"
          data-on={maxed ? '' : undefined}
          aria-hidden="true"
        />
        {attachments.length > 0 ? (
          <div className="prompt-bar__chips">
            {attachments.map((file, i) => {
              const image = getImage?.(file) ?? images?.[file];
              const removeFile = () => {
                setAttachments(a => {
                  const next = a.filter((_, j) => j !== i);
                  if (!next.includes(file)) latest.current.onDetach?.(file);
                  return next;
                });
                focusInput();
              };
              if (image && image.mediaType.startsWith('image/')) {
                return (
                  <span key={`${file}-${i}`} className="prompt-bar__chip prompt-bar__chip--image">
                    {onEditImage ? (
                      <button type="button" className="prompt-bar__chip-edit" aria-label={`Edit image ${file}`}
                        onClick={() => setEditingImage({ name: file, image })}>
                        <img className="prompt-bar__chip-thumb" src={`data:${image.mediaType};base64,${image.dataBase64}`} alt="" />
                      </button>
                    ) : <img
                      className="prompt-bar__chip-thumb"
                      src={`data:${image.mediaType};base64,${image.dataBase64}`}
                      alt={file}
                    />}
                    <button
                      type="button"
                      className="prompt-bar__chip-x"
                      aria-label={`Remove ${file}`}
                      onClick={removeFile}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} size={10} strokeWidth={2.5} />
                    </button>
                  </span>
                );
              }
              return (
                <span key={`${file}-${i}`} className="prompt-bar__chip">
                  <HugeiconsIcon icon={File02Icon} size={12} strokeWidth={2} />
                  <span className="prompt-bar__chip-name">{file}</span>
                  <button
                    type="button"
                    className="prompt-bar__chip-x"
                    aria-label={`Remove ${file}`}
                    onClick={removeFile}
                  >
                    <HugeiconsIcon icon={Cancel01Icon} size={10} strokeWidth={2.5} />
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}

        <textarea
          ref={inputRef}
          className="prompt-bar__input"
          rows={1}
          value={draft}
          placeholder={listening ? 'Listening…' : placeholder}
          aria-label="Prompt"
          aria-autocomplete="list"
          aria-controls={open === 'at' || open === 'slash' ? menuId : undefined}
          aria-activedescendant={list.length ? `${menuId}-${cursor}` : undefined}
          onFocus={modelOpen ? () => setModelOpen(false) : undefined}
          onChange={e => {
            setDraft(e.target.value);
            setCaret(e.target.selectionStart);
            if (maxed && !reduce && sparkBoost > 0) charge.current = Math.min(1, charge.current + 0.38 * sparkBoost);
            triggerPulse();
            setDismissed(false);
            closeMenus();
            setActive(0);
          }}
          onClick={e => setCaret(e.currentTarget.selectionStart)}
          onKeyUp={e => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={e => {
            const pasted: File[] = [];
            const items = e.clipboardData?.items;
            if (items) {
              for (const item of Array.from(items)) {
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                  const file = item.getAsFile();
                  if (file) pasted.push(file);
                }
              }
            }
            if (pasted.length === 0 && e.clipboardData?.files) {
              for (const file of Array.from(e.clipboardData.files)) {
                if (file.type.startsWith('image/')) pasted.push(file);
              }
            }
            if (pasted.length === 0 || !latest.current.onPasteFile) return;
            e.preventDefault();
            for (const file of pasted) {
              Promise.resolve(latest.current.onPasteFile(file)).then(name => {
                if (typeof name === 'string' && name) {
                  setAttachments(a => (a.includes(name) ? a : [...a, name]));
                }
              }).catch(() => {});
            }
          }}
        />

        <div className="prompt-bar__bar">
          <button
            type="button"
            className="prompt-bar__tool prompt-bar__plus"
            aria-label="Add files and sources"
            aria-haspopup="listbox"
            aria-expanded={plusOpen}
            data-on={plusOpen ? '' : undefined}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              setDismissed(true);
              setModelOpen(false);
              setEffortOpen(false);
              setActive(0);
              setPlusOpen(v => !v);
              focusInput();
            }}
          >
            <HugeiconsIcon icon={PlusSignIcon} size={19} strokeWidth={1.65} />
          </button>
          {permissionControl ? (
            <span className="prompt-bar__perm-slot" onPointerDown={() => closeMenus()}>
              {permissionControl}
            </span>
          ) : null}
          <span className="prompt-bar__spacer" />
          <div className="prompt-bar__meta-picks">
            {model ? (
              <button
                ref={modelTriggerRef}
                type="button"
                className="prompt-bar__pick prompt-bar__pick--model"
                aria-label="Choose model"
                aria-description={model.execution
                  ? `${model.name} — ${model.execution === 'direct' ? 'direct completion, no tools' : 'coding tools'}`
                  : model.name}
                title={model.execution
                  ? `${model.name} — ${model.execution === 'direct' ? 'Direct completion · no tools' : 'Coding tools'}`
                  : model.name}
                aria-haspopup="dialog"
                aria-expanded={modelOpen}
                aria-controls={modelOpen ? menuId : undefined}
                data-on={modelOpen ? '' : undefined}
                onMouseDown={e => e.preventDefault()}
                onClick={() => {
                  if (modelOpen) {
                    setModelOpen(false);
                    modelTriggerRef.current?.focus({ preventScroll: true });
                    return;
                  }
                  setDismissed(true);
                  setPlusOpen(false);
                  setEffortOpen(false);
                  setModelSearch('');
                  setModelMode(modelAuthMode(model.key, model.group, model.execution));
                  setModelProviderId(undefined);
                  setActiveModelIndex(undefined);
                  setModelOpen(true);
                }}
              >
                {selectedModelLogo && <img className="prompt-bar__brand-mark" src={selectedModelLogo} alt="" />}
                <span key={model.key} className="prompt-bar__swap" data-dir="up">{model.name}</span>
                {model.execution === 'direct' ? (
                  <span className="prompt-bar__pick-mode" data-mode="direct">
                    Direct
                  </span>
                ) : null}
                <HugeiconsIcon icon={ArrowDown01Icon} size={13} strokeWidth={1.8} aria-hidden="true" />
              </button>
            ) : null}
            {!effortInFooter && efforts.length > 0 ? (
              <button
                type="button"
                className="prompt-bar__pick prompt-bar__pick--effort"
                aria-label="Choose effort"
                aria-description={level}
                data-max={maxed ? '' : undefined}
                aria-haspopup="dialog"
                aria-expanded={effortOpen}
                aria-controls={effortOpen ? menuId : undefined}
                data-on={effortOpen ? '' : undefined}
                onClick={() => {
                  setDismissed(true);
                  setPlusOpen(false);
                  setModelOpen(false);
                  setEffortOpen(v => !v);
                  if (effortOpen) focusInput();
                }}
              >
                <span key={level} className="prompt-bar__swap" data-dir={effortDir}>{level}</span>
                <HugeiconsIcon icon={ArrowDown01Icon} size={12} strokeWidth={1.8} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          {onDictate ? (
            <button
              type="button"
              className="prompt-bar__tool prompt-bar__mic"
              aria-label={listening ? 'Stop dictation' : 'Dictate'}
              aria-pressed={listening}
              data-on={listening ? '' : undefined}
              onMouseDown={e => e.preventDefault()}
              onClick={toggleListen}
            >
              {listening ? (
                <span className="prompt-bar__eq" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              ) : (
                <HugeiconsIcon icon={Mic01Icon} size={17.5} strokeWidth={1.65} />
              )}
            </button>
          ) : null}
          {busy && canSend && onQueue && (
            <button type="button" className="prompt-bar__tool" title="Stop run (Esc)" aria-label="Stop" onClick={() => latest.current.onStop?.()}>
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" /></svg>
            </button>
          )}
          {busy && canSend && onSteer && (
            <button type="button" className="composer-run-btn" onClick={() => {
              if (onSteer(draft.trim(), { attachments, model, effort: level })) {
                if (value !== undefined) onChange?.('');
                else setDraft('');
                setAttachments([]);
              }
            }}>Steer</button>
          )}
          {busy && (
            <button
              type="button"
              className="composer-run-btn"
              aria-label="Stop"
              title="Stop current run"
              onMouseDown={e => e.preventDefault()}
              onClick={() => latest.current.onStop?.()}
            >
              Stop
            </button>
          )}
          <button
            type="button"
            className="prompt-bar__send"
            disabled={!armed}
            aria-label={busy && canSend && onQueue ? 'Queue message' : busy ? 'Stop' : 'Send'}
            title={busy && canSend && onQueue ? 'Queue message' : busy ? 'Stop run (Esc)' : 'Send'}
            data-armed={armed ? '' : undefined}
            data-pressed={pressed ? '' : undefined}
            onMouseDown={e => e.preventDefault()}
            onPointerDown={down}
            onPointerUp={up}
            onPointerCancel={up}
            onPointerLeave={up}
            onClick={() => {
              if (busy && !(canSend && onQueue)) latest.current.onStop?.();
              else send();
            }}
          >
            <SendGlyph busy={busy && !(canSend && onQueue)} morphDuration={morphDuration} squash={squash} tilt={tilt} />
          </button>
        </div>
      </div>
    </div>
    {editingImage && <ImageAttachmentEditor image={editingImage.image} name={editingImage.name}
      onCancel={() => setEditingImage(null)}
      onApply={image => { onEditImage?.(editingImage.name, image); setEditingImage(null); }} />}
    </>
  );
};

export default PromptBar;
