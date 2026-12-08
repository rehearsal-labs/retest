import type { VariantProps } from 'class-variance-authority';
import { cva } from 'class-variance-authority';

export { default as Button } from './Button.vue';

// Shape belongs here, never to the call site. Labelled buttons from 32px up are
// pills, the way Linear draws Invite and Export; the dense row sizes (24: sm,
// 28: md) are rounded rectangles; icon-only buttons hug a square, so they are
// circles.
// See AGENTS.md > Shape and size.
export const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium transition-all disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*=size-])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive',
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground hover:bg-primary/90',
        destructive:
          'bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60',
        outline:
          'border bg-background text-foreground shadow-xs hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-secondary/80',
        ghost:
          'hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        '2xs': 'h-6 rounded-sm gap-1 px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*=size-])]:size-3.5',
        'xs': 'h-7 rounded-md gap-1.5 px-2.5 text-13 has-[>svg]:px-2',
        'sm': 'h-8 rounded-full gap-1.5 px-3 has-[>svg]:px-2.5',
        'default': 'h-9 rounded-full px-4 py-2 has-[>svg]:px-3',
        'lg': 'h-10 rounded-full px-6 has-[>svg]:px-4',
        // A dialog's single call to action: larger text than lg without the 60px of cta.
        'xl': 'h-12 rounded-full px-6 text-base font-semibold has-[>svg]:px-4',
        'icon-2xs': 'size-6 rounded-full [&_svg:not([class*=size-])]:size-3.5',
        'icon-xs': 'size-7 rounded-full',
        'icon-sm': 'size-8 rounded-full',
        'icon': 'size-9 rounded-full',
        'icon-lg': 'size-10 rounded-full',
        // The onboarding and sign-in call to action: one 60px pill per screen.
        'cta': 'h-15 rounded-full px-6 text-base font-semibold',
        'icon-cta': 'size-15',
      },
      // `pill` makes a small button read as a chip. Standard-size buttons are
      // pills already; do not reach for this to soften a dense control.
      shape: {
        default: '',
        pill: 'rounded-full',
        // A button standing in for a field (combobox trigger): the input's rectangle.
        field: 'rounded-md',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
      shape: 'default',
    },
  },
);
export type ButtonVariants = VariantProps<typeof buttonVariants>;
