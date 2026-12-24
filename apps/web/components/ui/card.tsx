import type { HTMLAttributes } from 'react';

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  interactive?: boolean;
}

export function Card({ interactive = false, className, ...rest }: CardProps) {
  return <div className={['card', 'nx-card', interactive ? 'nx-card-interactive' : '', className].filter(Boolean).join(' ')} {...rest} />;
}
