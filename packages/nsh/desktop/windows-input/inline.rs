use super::*;
use crate::image::Frame;
use std::sync::Arc;
use windows::Win32::Graphics::Direct2D::{Common::D2D1_FILL_MODE_ALTERNATE, ID2D1Geometry};

/// Reusable premultiplied input image, including the device-specific bitmap.
#[derive(Clone)]
pub struct InputIcon(Arc<Frame>);

impl PartialEq for InputIcon {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl InputIcon {
    #[cfg(test)]
    pub(super) fn test_icon() -> Self {
        Self(Frame::from_bgra(1, 1, vec![0, 0, 255, 255]))
    }

    /// Decode a template tinted with 0xRRGGBB, or an unmodified avatar.
    pub fn png(bytes: &[u8], tint: Option<u32>) -> Option<Self> {
        let frame = crate::image::input_icon(bytes)?;
        let Some(rgb) = tint else {
            return Some(Self(frame));
        };
        let mut pixels = frame.data().to_vec();
        for pixel in pixels.chunks_exact_mut(4) {
            for channel in 0..3 {
                pixel[channel] =
                    ((((rgb >> (channel * 8)) & 255) * u32::from(pixel[3]) + 127) / 255) as u8;
            }
        }
        let (w, h) = frame.size();
        Some(Self(crate::image::input_bgra(w, h, pixels)))
    }
}

mod plan;
pub use plan::{Decoration, DecorationPlan};

use windows::Win32::Graphics::Direct2D::{Common::D2D_RECT_F, D2D1_INTERPOLATION_MODE_LINEAR};

#[derive(Clone, Copy, PartialEq)]
struct FormatKey {
    generation: u64,
    height: i32,
    spacing: i16,
    color: u32,
    gdi: bool,
    edit: u32,
}

#[derive(Default)]
pub(super) struct State {
    applied: RefCell<Option<Rc<DecorationPlan>>>,
    local: RefCell<Option<Rc<DecorationPlan>>>,
    style: Cell<Option<FormatKey>>,
    long_heads: Cell<u64>,
    layout: RefCell<Option<Layout>>,
}

struct Layout {
    mask: ID2D1Geometry,
    bounds: D2D_RECT_F,
    icons: Vec<(InputIcon, D2D_RECT_F)>,
}

impl State {
    #[cfg(test)]
    pub(super) fn icon_count(&self) -> usize {
        self.layout.borrow().as_ref().map_or(0, |l| l.icons.len())
    }

    pub(super) fn invalidate(&self) {
        self.style.set(None);
        self.layout.take();
    }

    pub(super) fn reset_document(&self) {
        self.local.take();
        self.invalidate();
    }

    pub(super) fn edited(&self, before: &str, after: &str) {
        let previous = self.local.take().or_else(|| self.applied.borrow().clone());
        if let Some(previous) = previous {
            self.local.replace(previous.edited(before, after));
        }
    }

    pub(super) fn prepare(&self, input: &InputState, e: &Editor, key: &DrawnKey) {
        let next = (!key.secure && input.multiline())
            .then(|| {
                crate::native::decorations(
                    Surface::by_key(input.surface)?.as_ref(),
                    &input.view.upgrade()?,
                )
            })
            .flatten();
        if next.is_none() {
            self.local.take();
            if self.applied.borrow().is_none() {
                return;
            }
        }
        if input.is_composing() {
            // Defer formatting until the IME releases the marked range.
            self.style.set(None);
            if next.is_none() {
                self.layout.take();
            }
            return;
        }
        let cf = e.props().char_format;
        let style = FormatKey {
            generation: key.font_gen,
            height: cf.Base.yHeight,
            spacing: cf.sSpacing,
            color: cf.Base.crTextColor.0,
            gdi: key.use_gdi,
            edit: input.count.get(),
        };
        if self.style.get() == Some(style)
            && next
                .as_ref()
                .zip(self.applied.borrow().as_ref())
                .is_some_and(|(a, b)| Rc::ptr_eq(a, b))
        {
            return;
        }

        let Some(doc) = e.document() else { return };
        // SAFETY: the active UI-thread editor owns this document.
        let length = unsafe { doc.Range(0, 0).and_then(|story| story.GetStoryLength()) };
        let Ok(length) = length else { return };
        let length = (length - 1).max(0);
        if next.as_ref().is_some_and(|p| p.length == length as usize) {
            self.local.take();
        }
        let plan = DecorationPlan::for_frame(next, self.local.borrow().clone(), length as usize);
        let mut applied = self.applied.borrow_mut();
        // A matching bridge reply only takes ownership. Reformatting here would
        // invalidate the same RichEdit recording a second time for one keypress.
        if self.style.get() == Some(style) && plan == *applied {
            *applied = plan;
            return;
        }
        if plan.is_none() && applied.is_none() {
            return;
        }
        // TOM ranges never move the selection. Restore the field's own attributes
        // before applying another plan, including any runs inherited by typing.
        // SAFETY: live UI-thread TOM objects and validated ranges within this story.
        e.without_undo(|| unsafe {
            if applied.is_some()
                && let Ok(all) = doc.Range(0, length + 1).and_then(|r| r.GetFont())
            {
                let _ = all.SetForeColor(style.color as i32);
                let _ = all.SetSpacing(f32::from(style.spacing) / 20.0);
            }
            *applied = None;
            let Some(p) = plan else { return };
            let em = style.height as f32 / 20.0;
            let measure = |units: &[u16]| {
                input
                    .make_layout(units, DWRITE_TEXT_ALIGNMENT_LEADING, false)
                    .map(|l| {
                        metrics(&l).widthIncludingTrailingWhitespace
                            / input.config.borrow().style.font_size.0.max(1.0)
                    })
            };
            let mut long_heads = 0u64;
            for (i, span) in p.spans.iter().enumerate() {
                if span.end > p.length || span.end.saturating_sub(span.start) < 2 {
                    return;
                }
                let (a, b) = (span.start as i32, span.end as i32);
                let Ok(text) = doc.Range(a, a + 2).and_then(|r| r.GetText()) else {
                    return;
                };
                if span.bracketed {
                    let Ok(end) = doc.Range(b - 1, b).and_then(|r| r.GetText()) else {
                        return;
                    };
                    if text.first() != Some(&u16::from(b'['))
                        || end.first() != Some(&u16::from(b']'))
                    {
                        return;
                    }
                    if text.get(1) == Some(&0x2003) {
                        long_heads |= 1 << i;
                    }
                } else if text.first() != Some(&u16::from(b'@')) {
                    return;
                }
            }
            let mut widths = [None; 3];
            for (i, span) in p.spans.iter().enumerate() {
                let (a, b) = (span.start as i32, span.end as i32);
                let Ok(font) = doc.Range(a, b).and_then(|r| r.GetFont()) else {
                    continue;
                };
                let rgb = span.rgb;
                let _ = font.SetForeColor(((rgb & 255) << 16 | (rgb & 0xff00) | rgb >> 16) as i32);
                if span.icon.is_none() {
                    continue;
                }
                let long = long_heads & (1 << i) != 0;
                let trigger: &[u16] = if long {
                    &[91, 0x2003]
                } else if span.bracketed {
                    &[91]
                } else {
                    &[64]
                };
                let width = widths[usize::from(span.bracketed) + usize::from(long)]
                    .get_or_insert_with(|| measure(trigger).unwrap_or(1.0));
                let at = a + i32::from(long);
                if let Ok(head) = doc.Range(at, at + 1).and_then(|r| r.GetFont()) {
                    let _ = head.SetSpacing((1.2 - *width) * em);
                }
            }
            self.long_heads.set(long_heads);
            *applied = Some(p);
        });
        self.style.set(Some(style));
        self.layout.take();
        e.mark_visual_dirty();
    }

    // Recompute only when RichEdit records a new frame. A blinking caret reuses
    // both the text command list and the same mask and bitmap positions.
    pub(super) fn layout(&self, input: &InputState, e: &Editor, cx: &DrawCx<'_>) {
        let applied = self.applied.borrow();
        let Some(plan) = applied.as_ref() else { return };
        let composition = if self.style.get().is_none() {
            // TSF can begin drawing before the composition-start note arrives.
            // Retain the last mask until RichEdit reports both unchanged sides.
            let Some((before, after)) = input.composing.get() else {
                return;
            };
            let Some(doc) = e.document() else { return };
            // SAFETY: read only the length, without disturbing the marked range.
            let Ok(n) = (unsafe { doc.Range(0, 0).and_then(|r| r.GetStoryLength()) }) else {
                return;
            };
            Some((before as usize, after as usize, (n - 1).max(0) as usize))
        } else {
            None
        };
        self.layout.take();
        let (w, h) = input.size.get();
        let (ox, oy) = input.origin.get();
        let scale = cx.scale.max(0.01);
        let style = input.config.borrow().style;
        let em = style.font_size.0;
        let line = line_pitch(&style);
        let bounds = rect_f(0., 0., w, h);
        let mut rects = vec![bounds];
        let mut icons = Vec::new();
        for (i, span) in plan.spans.iter().enumerate() {
            let Some(icon) = &span.icon else { continue };
            let offset = match composition {
                Some((before, after, length)) if span.end > before => {
                    if plan.length - span.start > after || length < after {
                        continue;
                    }
                    length as isize - plan.length as isize
                }
                _ => 0,
            };
            let mut slot = |index: usize, units: u32, fallback: f32| {
                let index = index.checked_add_signed(offset)?;
                let start = e.position(index as u32);
                let y = (start.y - oy) as f32 / scale;
                if y >= h || y + line <= 0. {
                    return None;
                }
                let end = e.position(index as u32 + units);
                let x = (start.x - ox) as f32 / scale;
                let dx = if start.y == end.y && start.x != end.x {
                    (end.x - start.x) as f32 / scale
                } else {
                    fallback
                };
                let left = x.min(x + dx);
                rects.push(rect_f(left, y, dx.abs(), line));
                Some(rect_f(left, y + (line - em) * 0.5, em, em))
            };
            let units = if self.long_heads.get() & (1 << i) != 0 {
                2
            } else {
                1
            };
            if let Some(rect) = slot(span.start, units, 1.2 * em) {
                icons.push((icon.clone(), rect));
            }
            if span.bracketed {
                slot(span.end - 1, 1, 0.4 * em);
            }
        }
        if rects.len() == 1 {
            return;
        }
        // Even-odd fill removes just the delimiters from the transparent
        // recording, without painting over the underlying glass surface.
        unsafe {
            let parts: windows::core::Result<Vec<Option<ID2D1Geometry>>> = rects
                .iter()
                .map(|r| {
                    cx.gfx
                        .factory
                        .CreateRectangleGeometry(r)
                        .and_then(|g| g.cast())
                        .map(Some)
                })
                .collect();
            if let Ok(parts) = parts
                && let Ok(mask) = cx
                    .gfx
                    .factory
                    .CreateGeometryGroup(D2D1_FILL_MODE_ALTERNATE, &parts)
                    .and_then(|g| g.cast())
            {
                self.layout.replace(Some(Layout {
                    mask,
                    bounds,
                    icons,
                }));
            }
        }
    }

    pub(super) fn begin(&self, cx: &mut DrawCx<'_>) -> bool {
        if let Some(layout) = self.layout.borrow().as_ref() {
            cx.push_clip_geometry(&layout.mask, layout.bounds);
            return true;
        }
        false
    }

    pub(super) fn finish(&self, cx: &mut DrawCx<'_>, clipped: bool) {
        if !clipped {
            return;
        }
        cx.pop();
        if let Some(layout) = self.layout.borrow().as_ref() {
            for (icon, rect) in &layout.icons {
                if let Some(bitmap) = icon.0.bitmap(cx.dc) {
                    // SAFETY: the cached frame belongs to this live device context.
                    unsafe {
                        cx.dc.DrawBitmap(
                            &bitmap,
                            Some(rect),
                            1.,
                            D2D1_INTERPOLATION_MODE_LINEAR,
                            None,
                            None,
                        )
                    };
                }
            }
        }
    }
}
