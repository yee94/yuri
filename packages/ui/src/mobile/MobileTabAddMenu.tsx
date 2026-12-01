import { useState, type ReactNode } from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

export function MobileTabAddMenu({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="mobileGlass" size="mobileIcon" className="yuri-mobile-inverse-action" aria-label={label}>
          <Icon name="add" className={cn('size-5 transition-transform duration-150 motion-reduce:transition-none', open ? 'rotate-45' : 'rotate-0')} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="bottom" className="min-w-44">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
