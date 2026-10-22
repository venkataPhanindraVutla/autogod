import * as ScrollAreaPrimitive from '@radix-ui/react-scroll-area'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils'

/** The viewport is a focusable region, so a keyboard user can scroll it with the arrow keys. */
export function ScrollArea({ className, children, label, ...props }: ComponentProps<typeof ScrollAreaPrimitive.Root> & { label: string }) {
  return (
    <ScrollAreaPrimitive.Root data-slot="scroll-area" className={cn('relative overflow-hidden', className)} {...props}>
      <ScrollAreaPrimitive.Viewport role="region" aria-label={label} tabIndex={0} className="h-full w-full rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-primary">
        {children}
      </ScrollAreaPrimitive.Viewport>
      <ScrollAreaPrimitive.Scrollbar orientation="vertical" className="flex w-2 touch-none p-0.5">
        <ScrollAreaPrimitive.Thumb className="relative flex-1 rounded-full bg-border" />
      </ScrollAreaPrimitive.Scrollbar>
    </ScrollAreaPrimitive.Root>
  )
}
