import type { ButtonHTMLAttributes } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: 'nx-btn nx-btn-primary',
  secondary: 'nx-btn nx-btn-secondary',
  danger: 'nx-btn nx-btn-danger danger',
  ghost: 'nx-btn nx-btn-ghost link',
};

const SIZE_CLASS: Record<ButtonSize, string> = {
  sm: 'nx-btn-sm',
  md: 'nx-btn-md',
};

export function Button({ variant = 'primary', size = 'md', className, type = 'button', ...rest }: ButtonProps) {
  const cls = [VARIANT_CLASS[variant], SIZE_CLASS[size], className].filter(Boolean).join(' ');
  return <button type={type} className={cls} {...rest} />;
}
