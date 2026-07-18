'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

const alertVariants = cva(
  'relative flex gap-3 rounded-lg border p-4 text-sm [&>svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'border-slate-200 bg-slate-50 text-slate-800 [&>svg]:text-slate-600',
        info: 'border-sky-200 bg-sky-50 text-sky-800 [&>svg]:text-sky-600',
        success: 'border-emerald-200 bg-emerald-50 text-emerald-800 [&>svg]:text-emerald-600',
        warning: 'border-amber-200 bg-amber-50 text-amber-800 [&>svg]:text-amber-600',
        destructive: 'border-rose-200 bg-rose-50 text-rose-800 [&>svg]:text-rose-600',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
);

type AlertProps = React.ComponentProps<'div'> &
  VariantProps<typeof alertVariants> & {
    icon?: React.ElementType;
  };

function Alert({ className, variant = 'default', icon, children, ...props }: AlertProps) {
  const Icon: React.ElementType =
    icon ??
    {
      default: Info,
      info: Info,
      success: CheckCircle2,
      warning: AlertTriangle,
      destructive: XCircle,
    }[variant ?? 'default'];

  return (
    <div
      role="alert"
      data-slot="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    >
      <Icon className="mt-0.5 size-5" aria-hidden="true" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<'p'>) {
  return <p data-slot="alert-title" className={cn('font-semibold leading-none', className)} {...props} />;
}

function AlertDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return <p data-slot="alert-description" className={cn('mt-1 leading-relaxed', className)} {...props} />;
}

export { Alert, AlertTitle, AlertDescription };
