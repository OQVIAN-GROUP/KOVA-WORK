import type { CSSProperties, ReactNode } from 'react';

interface GooeyNavProps {
  items: { label: string; href?: string; icon?: ReactNode }[];
  initialActiveIndex?: number;
  activeIndex?: number;
  onChange?: (index: number, item: GooeyNavProps['items'][number]) => void;
  theme?: 'dark' | 'light';
  color?: string;
  activeTextColor?: string;
  colors?: string[];
  size?: 'sm' | 'md' | 'lg';
  frame?: boolean;
  animationTime?: number;
  particleCount?: number;
  spread?: number;
  timeVariance?: number;
  gooeyness?: number;
  wobble?: number;
  hoverEffect?: boolean;
  className?: string;
  radio?: boolean;
  style?: CSSProperties;
}

export default function GooeyNav(props: GooeyNavProps): ReactNode;
