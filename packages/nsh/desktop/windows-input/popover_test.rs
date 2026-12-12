    #[test]
    fn yuri_popover_blurs_the_window_beneath_it() {
        let gfx = gfx::get().expect("Direct2D or WARP");
        let size = (160, 100);
        let surface = Surface::new(Default::default());
        surface.resized(size, 1.0);
        let root = &surface.root;
        let paper = view(Some(root), 2, ViewKind::View, rect(0.0, 0.0, 160.0, 100.0));
        paper.state_mut().style.background_color = Color(0xffffffff);
        let ink = view(Some(root), 3, ViewKind::View, rect(0.0, 0.0, 80.0, 100.0));
        ink.state_mut().style.background_color = Color(0x000000ff);
        let panel = view(Some(root), 4, ViewKind::View, rect(20.0, 25.0, 120.0, 50.0));
        panel.state_mut().props.beyond_root = !crate::YURI_IN_WINDOW_OVERLAYS;
        panel.state_mut().style.effects = Some(std::sync::Arc::new(Effects {
            backdrop_filters: vec![nsh_core::Filter::Blur(Points(8.0))],
            ..Effects::default()
        }));
        let back = target(&gfx, size);
        draw_into(&surface, &gfx, &back, 1.0, false, None, None, None).unwrap();
        let pixels = read(&gfx, &back, size);
        let gray = |x: usize, y: usize| pixels[(y * 160 + x) * 4];
        assert_eq!((gray(79, 10), gray(80, 10)), (0, 255));
        assert!(gray(79, 50) > 60 && gray(80, 50) < 195);
        assert!(gray(79, 50).abs_diff(gray(80, 50)) < 32);
        assert!(gray(40, 50) < 16 && gray(120, 50) > 239);
    }
