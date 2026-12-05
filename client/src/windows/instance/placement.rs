use super::x11::{PhysRect, X11};

#[derive(Clone, Copy, Debug)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl Rect {
    pub fn right(&self) -> f32 {
        self.x + self.width
    }

    pub fn bottom(&self) -> f32 {
        self.y + self.height
    }
}

fn intersect(a: PhysRect, b: PhysRect) -> Option<PhysRect> {
    let left = a.x.max(b.x);
    let top = a.y.max(b.y);
    let right = (a.x + a.width as i32).min(b.x + b.width as i32);
    let bottom = (a.y + a.height as i32).min(b.y + b.height as i32);
    if right <= left || bottom <= top {
        return None;
    }
    Some(PhysRect {
        x: left,
        y: top,
        width: (right - left) as u32,
        height: (bottom - top) as u32,
    })
}

/// 主屏工作区（逻辑像素）。优先 _NET_WORKAREA ∩ RandR monitor；失败返回 None 由 winit 兜底。
pub fn logical_workarea(
    x11: Option<&X11>,
    monitor_selection: &str,
    scale_factor: f32,
) -> Option<Rect> {
    let x11 = x11?;
    let workarea = x11.workarea()?;
    let rect = match x11.monitor(monitor_selection) {
        Some(monitor) => intersect(workarea, monitor).unwrap_or(workarea),
        None => workarea,
    };
    let scale = if scale_factor > 0.01 {
        scale_factor
    } else {
        1.0
    };
    Some(Rect {
        x: rect.x as f32 / scale,
        y: rect.y as f32 / scale,
        width: rect.width as f32 / scale,
        height: rect.height as f32 / scale,
    })
}

pub fn pet_position(
    work: Rect,
    width: f32,
    height: f32,
    offset_x: i32,
    offset_y: i32,
) -> (f32, f32) {
    let mut x = work.right() - width - offset_x as f32;
    let mut y = work.bottom() - height - offset_y as f32;

    if work.width >= width {
        x = x.clamp(work.x, work.right() - width);
    } else {
        x = work.x;
    }
    if work.height >= height {
        y = y.clamp(work.y, work.bottom() - height);
    } else {
        y = work.y;
    }
    (x.round(), y.round())
}

pub fn offsets(work: Rect, x: f32, y: f32, width: f32, height: f32) -> (i32, i32) {
    (
        (work.right() - (x + width)).round() as i32,
        (work.bottom() - (y + height)).round() as i32,
    )
}
