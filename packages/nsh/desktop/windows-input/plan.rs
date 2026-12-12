use super::InputIcon;
use std::rc::Rc;

/// Sorted non-overlapping decorations for one draft.
#[derive(PartialEq)]
pub struct DecorationPlan {
    /// Logical UTF-16 units, excluding RichEdit's final paragraph mark.
    pub length: usize,
    /// Ranges in the same coordinate system.
    pub spans: Vec<Decoration>,
}

/// Decoration of an existing reference in a plain input.
#[derive(Clone, PartialEq)]
pub struct Decoration {
    /// Inclusive trigger offset.
    pub start: usize,
    /// Exclusive end of the reference.
    pub end: usize,
    /// Label tint, 0xRRGGBB.
    pub rgb: u32,
    /// Bracketed citations and pasted blocks use `[` instead of `@`.
    pub bracketed: bool,
    /// Absent for tint-only pasted blocks.
    pub icon: Option<InputIcon>,
}

impl DecorationPlan {
    pub(super) fn for_frame(
        incoming: Option<Rc<Self>>,
        local: Option<Rc<Self>>,
        length: usize,
    ) -> Option<Rc<Self>> {
        let incoming = incoming?;
        if incoming.length == length {
            return (incoming.spans.len() <= 64).then_some(incoming);
        }
        local.filter(|p| p.length == length && !p.spans.is_empty())
    }

    // A native edit can paint before the engine has delivered its matching props.
    // Carry only intact ranges through that edit. Never infer a new reference from text.
    pub(super) fn edited(&self, before: &str, after: &str) -> Option<Rc<Self>> {
        let (old, new) = if let Some(added) = after.strip_prefix(before) {
            ("", added)
        } else if let Some(removed) = before.strip_prefix(after) {
            (removed, "")
        } else {
            let prefix = before
                .bytes()
                .zip(after.bytes())
                .take_while(|(a, b)| a == b)
                .count();
            let prefix = before.floor_char_boundary(prefix);
            (&before[prefix..], &after[prefix..])
        };
        let start = self.length.checked_sub(old.encode_utf16().count())?;
        let length = start + new.encode_utf16().count();
        let suffix = old
            .chars()
            .rev()
            .zip(new.chars().rev())
            .take_while(|(a, b)| a == b)
            .map(|(c, _)| c.len_utf16())
            .sum::<usize>();
        let spans = self
            .spans
            .iter()
            .filter_map(|span| {
                if span.end <= start {
                    return Some(span.clone());
                }
                if span.start < self.length - suffix {
                    return None;
                }
                let mut shifted = span.clone();
                shifted.start = length - (self.length - span.start);
                shifted.end = length - (self.length - span.end);
                Some(shifted)
            })
            .collect();
        Some(Rc::new(Self { length, spans }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(length: usize) -> Rc<DecorationPlan> {
        Rc::new(DecorationPlan {
            length,
            spans: vec![Decoration {
                start: 0,
                end: 8,
                bracketed: false,
                rgb: 1,
                icon: None,
            }],
        })
    }

    #[test]
    fn yuri_inline_typing_before_bridge_reply_keeps_reference() {
        let previous = plan(9);
        let local = previous.edited("@General ", "@General a").unwrap();
        let frame = DecorationPlan::for_frame(Some(previous), Some(local.clone()), 10);
        assert_eq!(frame.as_ref().map(|p| p.spans.len()), Some(1));
        assert!(DecorationPlan::for_frame(None, Some(local.clone()), 10).is_none());
        let fresh = plan(10);
        assert!(Rc::ptr_eq(
            &DecorationPlan::for_frame(Some(fresh.clone()), Some(local), 10).unwrap(),
            &fresh
        ));
    }

    #[test]
    fn yuri_inline_tracks_rapid_utf16_edits_and_drops_touched_references() {
        let original = plan(9);
        let first = original.edited("@General ", "📎@General ").unwrap();
        let second = first.edited("📎@General ", "📎图@General ").unwrap();
        assert_eq!((second.spans[0].start, second.spans[0].end), (3, 11));
        let backspace = second.edited("📎图@General ", "📎图@General").unwrap();
        assert_eq!(backspace.spans.len(), 1);
        let removed = backspace.edited("📎图@General", "📎图@Genera").unwrap();
        assert!(removed.spans.is_empty());
        assert!(DecorationPlan::for_frame(Some(original), Some(removed), 10).is_none());
    }
}
