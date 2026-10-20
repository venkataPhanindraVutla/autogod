/**
 * The skeleton keeps the confirm sheet in the document instead of a portal.
 * renderToStaticMarkup would otherwise drop the target list, and a mock
 * confirm that hides its targets is the failure this panel exists to avoid.
 */
import * as Dialog from '@radix-ui/react-dialog'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from '../../lib/utils'

export function Sheet({ children, ...props }: ComponentProps<typeof Dialog.Root>) {
  // The mock confirm stays on screen. A modal dialog would set pointer-events:
  // none on the rest of the shell, so the theme controls could not be used.
  return (
    <Dialog.Root modal={false} {...props}>
      {children}
    </Dialog.Root>
  )
}

export function SheetContent({ className, children, ...props }: ComponentProps<typeof Dialog.Content>) {
  return (
    <Dialog.Content
      data-slot="sheet-content"
      className={cn('rounded-xl border border-border bg-card p-4 text-card-foreground shadow-sm', className)}
      {...props}
    >
      {children}
    </Dialog.Content>
  )
}

export function SheetHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('mb-3 flex flex-col gap-1', className)} {...props} />
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof Dialog.Title>) {
  return <Dialog.Title className={cn('text-base font-semibold', className)} {...props} />
}

export function SheetDescription({ className, ...props }: ComponentProps<typeof Dialog.Description>) {
  return <Dialog.Description className={cn('text-sm text-muted-foreground', className)} {...props} />
}

export function SheetFooter({ children }: { children: ReactNode }) {
  return <div className="mt-4 flex justify-end gap-2">{children}</div>
}
