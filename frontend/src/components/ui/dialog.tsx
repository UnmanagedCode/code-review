import * as React from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { XIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ReturnFocusContext, useContentFocus, useReturnFocus } from '@/lib/modalFocus';

/**
 * Radix focuses with `preventScroll` on open and when Tab wraps, which can leave the control outside the body's view.
 * A control already in view does not move. Neither does one being clicked (`:active`), which would slide from under the
 * pointer, nor a radio group's root, which hands focus on to its checked item.
 */
function revealFocused({ target }: React.FocusEvent) {
  if (target.getAttribute('role') !== 'radiogroup' && !target.matches(':active')) target.scrollIntoView?.({ block: 'nearest' });
}

/** Every app modal opens from state, never a Trigger: the root reads its opener for the content's focus return. */
function Dialog(props: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const returnFocus = useReturnFocus(!!props.open);
  return <ReturnFocusContext.Provider value={returnFocus}><DialogPrimitive.Root data-slot="dialog" {...props} /></ReturnFocusContext.Provider>;
}
const DialogTrigger = (props: React.ComponentProps<typeof DialogPrimitive.Trigger>) => <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
const DialogClose = (props: React.ComponentProps<typeof DialogPrimitive.Close>) => <DialogPrimitive.Close data-slot="dialog-close" {...props} />;

function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn('fixed inset-0 z-50 bg-black/40 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0', className)}
      {...props}
    />
  );
}
const CloseButton = () => (
  <DialogPrimitive.Close className="absolute top-2.5 right-2.5 inline-flex size-7 items-center justify-center rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:outline-hidden [&_svg]:size-4">
    <XIcon />
    <span className="sr-only">Close</span>
  </DialogPrimitive.Close>
);
function DialogContent({ className, children, showCloseButton = true, onOpenAutoFocus, onCloseAutoFocus, ...props }: React.ComponentProps<typeof DialogPrimitive.Content> & { showCloseButton?: boolean }) {
  const focus = useContentFocus(onOpenAutoFocus, onCloseAutoFocus);
  return (
    <DialogPrimitive.Portal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          'fixed top-[50%] left-[50%] z-50 flex flex-col max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto rounded-xl border bg-background p-6 shadow-xl duration-200 focus:outline-none [&>*:not([data-slot=dialog-body])]:shrink-0 has-data-[slot=dialog-body]:pb-4 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 sm:max-w-lg',
          className,
        )}
        {...props}
        ref={focus.ref}
        onOpenAutoFocus={focus.onOpenAutoFocus}
        onCloseAutoFocus={focus.onCloseAutoFocus}
      >
        {children}
        {showCloseButton && <CloseButton />}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
/**
 * The scrolling part of a dialog with a footer: header and fields, with the footer its sibling below, so nothing is
 * ever painted over a control. It reaches the dialog's edges (focus rings are not clipped) and holds the Close button,
 * which scrolls with the header; such a dialog's content sets `showCloseButton={false}`.
 */
function DialogBody({ className, children, ...props }: React.ComponentProps<'div'>) {
  return (
    <div data-slot="dialog-body" className={cn('relative -mx-6 -mt-6 -mb-1 flex min-h-0 flex-1 scroll-py-1 flex-col gap-4 overflow-y-auto px-6 pt-6 pb-1 [&>*]:shrink-0', className)} onFocus={revealFocused} {...props}>
      {children}
      <CloseButton />
    </div>
  );
}
function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="dialog-header" className={cn('flex flex-col gap-1.5 pr-6 text-left', className)} {...props} />;
}
function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="dialog-footer" className={cn('flex flex-wrap items-center justify-end gap-2 pt-2', className)} {...props} />;
}
function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn('text-lg leading-none font-semibold', className)} {...props} />;
}
function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description data-slot="dialog-description" className={cn('text-sm text-muted-foreground', className)} {...props} />;
}

export { Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogOverlay, DialogTitle, DialogTrigger };
