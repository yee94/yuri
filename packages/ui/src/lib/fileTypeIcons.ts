import spriteContent from '../assets/icons/file-types/sprite.svg?raw';

export { getFileTypeIconHref } from './fileTypeIconResolution';

const FILE_TYPE_SPRITE_ROOT_ID = 'yuri-file-type-icon-sprite-root';

const mountFileTypeSprite = (): void => {
  if (typeof document === 'undefined') {
    return;
  }

  if (document.getElementById(FILE_TYPE_SPRITE_ROOT_ID)) {
    return;
  }

  const attach = () => {
    if (document.getElementById(FILE_TYPE_SPRITE_ROOT_ID)) {
      return;
    }

    const root = document.createElement('div');
    root.id = FILE_TYPE_SPRITE_ROOT_ID;
    root.setAttribute('aria-hidden', 'true');
    root.style.position = 'absolute';
    root.style.width = '0';
    root.style.height = '0';
    root.style.overflow = 'hidden';
    root.innerHTML = spriteContent;
    // Keep this large subtree ahead of body-level portals: as their previous sibling,
    // every overlay mount/unmount restyles all ~6k sprite nodes (~30ms per toggle).
    document.body.insertBefore(root, document.body.firstChild);
  };

  if (document.body) {
    attach();
    return;
  }

  document.addEventListener('DOMContentLoaded', attach, { once: true });
};

mountFileTypeSprite();
