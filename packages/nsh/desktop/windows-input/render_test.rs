#[test]
fn yuri_inline_attachment_preserves_editor_and_clears_on_removal() {
    use crate::{Decoration, DecorationPlan, InputIcon, NativeComponent};
    struct Registration(Rc<DecorationPlan>);
    impl NativeComponent for Registration {
        fn input_decorations(&self) -> Option<Rc<DecorationPlan>> {
            Some(self.0.clone())
        }
        fn set_prop(&mut self, _: &str, _: Option<&serde_json::Value>) {}
    }
    let gfx = crate::gfx::get().expect("Direct2D");
    let surface = Surface::new(Default::default());
    surface.resized((400, 200), 1.0);
    let text = "图📎[1797042659725_d.png]\n@agent [paste]";
    let length = text.encode_utf16().count();
    let registration = NshView::new(300, nsh_core::ViewKind::Native);
    let (view, input, _) = make_input_with_family(&surface, 301, "Segoe UI", text);
    let icon = InputIcon::test_icon();
    let plan = DecorationPlan {
        length,
        spans: vec![
            Decoration {
                start: 3,
                end: 24,
                rgb: 0x123456,
                bracketed: true,
                icon: Some(icon),
            },
            Decoration {
                start: 25,
                end: 31,
                rgb: 0xabcdef,
                bracketed: false,
                icon: Some(InputIcon::test_icon()),
            },
            Decoration {
                start: 32,
                end: length,
                rgb: 0x123456,
                bracketed: true,
                icon: None,
            },
        ],
    };
    crate::native::install_test_decoration(
        &surface,
        &registration,
        Box::new(Registration(Rc::new(plan))),
    );
    registration.insert_before(&surface.root, None);
    view.insert_before(&surface.root, None);
    view.state_mut().frame = Bounds::new(Point::default(), Size::new(Points(340.0), Points(100.0)));
    let target = crate::render::target_bitmap(&gfx.dc, (400, 200), 1.0).unwrap();
    let draw = || crate::render::draw_into_for_test(&surface, &gfx, &target, 1.0).unwrap();
    let selection = input.selection();
    draw();
    assert_eq!(input.inline.icon_count(), 2);
    assert_eq!(input.text(), text);
    assert_eq!(input.selection(), selection);
    let doc = editor(&input).document().unwrap();
    let color = || unsafe {
        doc.Range(4, 5)
            .unwrap()
            .GetFont()
            .unwrap()
            .GetForeColor()
            .unwrap()
    };
    assert_eq!(color(), 0x563412);
    draw();
    assert_eq!(input.record_count.get(), 1);
    input.composing.set(Some((24, 0)));
    editor(&input).mark_visual_dirty();
    draw();
    assert_eq!(input.inline.icon_count(), 1);
    input.composing.set(None);
    draw();
    assert_eq!(input.inline.icon_count(), 2);
    // Paint multiple native changes with the registration still one draft behind.
    set_selection(&view, length as u32, length as u32);
    for chunk in ["a", "图", "📎"] {
        replace_selection(&input, chunk);
        process(&surface, &view, &input);
        draw();
        assert_eq!(input.inline.icon_count(), 2);
        assert_eq!(color(), 0x563412);
    }
    let selection = input.selection();
    crate::native::deleted(&surface, &registration);
    draw();
    assert_eq!(input.inline.icon_count(), 0);
    assert_eq!(color(), 0);
    assert_eq!(input.text(), format!("{text}a图📎"));
    assert_eq!(input.selection(), selection);
}
