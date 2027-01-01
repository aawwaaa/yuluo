//! winit 窗口事件：尺寸、缩放与移动，以及贴角定位和位置持久化。

use std::rc::Rc;
use std::time::Duration;

use slint::winit_030::{EventResult, WinitWindowAccessor, winit};
use slint::{ComponentHandle, LogicalPosition, TimerMode};

use super::{InstanceView, pet, placement};

impl InstanceView {
    pub(super) fn register_window_events(self: &Rc<Self>) {
        let weak = self.self_weak.borrow().clone();
        self.ui
            .window()
            .on_winit_window_event(move |_window, event| {
                if let Some(view) = weak.upgrade() {
                    match event {
                        winit::event::WindowEvent::Resized(_) => view.on_resized(),
                        winit::event::WindowEvent::Moved(position) => {
                            view.on_moved(position.x, position.y)
                        }
                        winit::event::WindowEvent::ScaleFactorChanged { .. } => {
                            view.on_scale_changed()
                        }
                        winit::event::WindowEvent::CursorMoved { position, .. } => {
                            let scale = view.ui.window().scale_factor().max(0.01);
                            view.last_cursor
                                .set((position.x as f32 / scale, position.y as f32 / scale));
                        }
                        winit::event::WindowEvent::HoveredFile(_) => {
                            if view.ui.get_active() {
                                view.composer_hover_file();
                            }
                        }
                        winit::event::WindowEvent::HoveredFileCancelled => {
                            view.composer_hover_cancelled();
                        }
                        winit::event::WindowEvent::DroppedFile(path) => {
                            if view.ui.get_active() {
                                view.composer_drop_file(path.clone());
                            }
                        }
                        _ => {}
                    }
                }
                EventResult::Propagate
            });
    }

    fn on_resized(&self) {
        self.refresh_placement();
    }

    fn on_scale_changed(&self) {
        self.refresh_placement();
    }

    fn on_moved(&self, x: i32, y: i32) {
        if !self.pet_shell {
            return;
        }
        let Some(work) = *self.work.borrow() else {
            return;
        };
        let scale = self.ui.window().scale_factor().max(0.01);
        let width = self.config.pet.width as f32;
        let height = self.config.pet.height as f32;
        let (offset_x, offset_y) =
            placement::offsets(work, x as f32 / scale, y as f32 / scale, width, height);
        self.offsets.set((offset_x, offset_y));

        let weak = self.self_weak.borrow().clone();
        self.save_timer.stop();
        self.save_timer.start(
            TimerMode::SingleShot,
            Duration::from_millis(500),
            move || {
                if let Some(view) = weak.upgrade() {
                    view.save_now();
                }
            },
        );
    }

    fn refresh_placement(&self) {
        if !self.pet_shell {
            return;
        }
        let scale = self.ui.window().scale_factor();
        let work = placement::logical_workarea(self.x11.as_ref(), &self.config.pet.monitor, scale)
            .or_else(|| pet::fallback_workarea(self.ui.window()));
        if let Some(work) = work {
            let (offset_x, offset_y) = self.offsets.get();
            let (x, y) = placement::pet_position(
                work,
                self.config.pet.width as f32,
                self.config.pet.height as f32,
                offset_x,
                offset_y,
            );
            *self.work.borrow_mut() = Some(work);
            self.ui.window().set_position(LogicalPosition::new(x, y));
        }
        self.apply_hit_test();
    }
}
