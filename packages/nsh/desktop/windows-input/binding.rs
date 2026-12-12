// A decoration component belongs to its immediately following editor, even
// when several retained windows reuse the same test IDs.
pub(crate) fn decorations(surface: &Surface, view: &NshView) -> Option<Rc<crate::DecorationPlan>> {
    let previous = view.parent_view()?.with_children(|children| {
        let index = children.iter().position(|v| v.id() == view.id())?;
        Some(children.get(index.checked_sub(1)?)?.id())
    })?;
    let item = component_item(surface, previous)?;
    item.component
        .try_borrow()
        .ok()?
        .as_ref()?
        .input_decorations()
}

impl ComponentContext {
    /// Redraw the editor even when only the zero-size registration changed.
    pub fn invalidate_decorated_input(&self) {
        if let Some(view) = Surface::by_key(self.surface).and_then(|s| s.view(self.id))
            && let Some(parent) = view.parent_view()
        {
            parent.changed();
        }
    }
}

#[cfg(test)]
pub(crate) fn install_test_decoration(
    surface: &Rc<Surface>,
    view: &NshView,
    component: Box<dyn NativeComponent>,
) {
    create(surface, view);
    component_item(surface, view.id())
        .unwrap()
        .component
        .replace(Some(component));
}
