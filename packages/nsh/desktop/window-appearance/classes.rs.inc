    fn window_environment(&self, key: Key) -> ClassEnvironment {
        let mut env = self.class_env;
        if let Some(dark) = self.nodes[key as usize].window_dark {
            env.dark = dark;
        }
        env
    }

    pub(super) fn set_window_scheme(&mut self, key: Key, dark: bool) {
        self.nodes[key as usize].props.get_or_insert_default().window_dark = Some(dark);
        self.mark(key, dirty::VIEW_PROPS);
        self.update_window_scheme(key, Some(dark));
    }

    pub(super) fn inherit_window_scheme(&mut self, key: Key, parent: Key) {
        let inherited = self.nodes[parent as usize].window_dark;
        self.update_window_scheme(key, inherited);
    }

    fn update_window_scheme(&mut self, key: Key, inherited: Option<bool>) {
        let node = &mut self.nodes[key as usize];
        let next = node.props.as_ref().and_then(|p| p.window_dark).or(inherited);
        if next == node.window_dark { return; }
        let changed = next.unwrap_or(self.class_env.dark) != node.window_dark.unwrap_or(self.class_env.dark);
        node.window_dark = next;
        let overlay = node.is_overlay();
        let restyle = changed && node.classes.as_ref().is_some_and(|c| c.deps() & deps::DARK != 0);
        let parts = changed.then(|| node.parts.as_deref()).flatten().map(|parts| {
            parts.classes.iter().filter(|(_, c)| c.deps() & deps::DARK != 0)
                .map(|(part, _)| *part).collect::<Vec<_>>()
        });
        if !node.children.is_empty() {
            for child in node.children.clone() {
                self.update_window_scheme(child, next);
            }
        }
        if overlay { self.mark(key, dirty::VIEW_PROPS); }
        if restyle { self.restyle(key); }
        if let Some(parts) = parts {
            for part in parts { self.part_changed(key, part); }
        }
    }
