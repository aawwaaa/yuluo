use x11rb::connection::Connection;
use x11rb::protocol::randr::ConnectionExt as RandrConnectionExt;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConnectionExt as XprotoConnectionExt, InputFocus, Window,
};
use x11rb::rust_connection::RustConnection;

#[derive(Clone, Copy, Debug)]
pub struct PhysRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

pub struct X11 {
    conn: RustConnection,
    screen: usize,
    root: Window,
}

impl X11 {
    pub fn connect() -> Option<Self> {
        match x11rb::connect(None) {
            Ok((conn, screen_num)) => {
                let root = conn.setup().roots.get(screen_num)?.root;
                Some(Self {
                    conn,
                    screen: screen_num,
                    root,
                })
            }
            Err(err) => {
                eprintln!("X11 连接失败，位置/焦点功能降级：{err}");
                None
            }
        }
    }

    fn atom(&self, name: &str) -> Option<Atom> {
        self.conn
            .intern_atom(false, name.as_bytes())
            .ok()?
            .reply()
            .ok()
            .map(|reply| reply.atom)
    }

    fn cardinals(&self, property: Atom, count: u32) -> Option<Vec<u32>> {
        let reply = self
            .conn
            .get_property(false, self.root, property, AtomEnum::CARDINAL, 0, count)
            .ok()?
            .reply()
            .ok()?;
        reply.value32().map(|values| values.collect())
    }

    pub fn workarea(&self) -> Option<PhysRect> {
        let values = self.cardinals(self.atom("_NET_WORKAREA")?, 32)?;
        if values.len() < 4 {
            return None;
        }
        let mut desktop = 0usize;
        if let Some(current) = self
            .atom("_NET_CURRENT_DESKTOP")
            .and_then(|atom| self.cardinals(atom, 1))
            .and_then(|values| values.first().copied())
        {
            desktop = current as usize;
        }
        let offset = desktop.saturating_mul(4).min(values.len() - 4);
        Some(PhysRect {
            x: values[offset] as i32,
            y: values[offset + 1] as i32,
            width: values[offset + 2],
            height: values[offset + 3],
        })
    }

    pub fn monitor(&self, selection: &str) -> Option<PhysRect> {
        let reply = self
            .conn
            .randr_get_monitors(self.root, true)
            .ok()?
            .reply()
            .ok()?;
        let monitors = reply.monitors;
        if monitors.is_empty() {
            return None;
        }
        let chosen = if !selection.is_empty() && selection.chars().all(|c| c.is_ascii_digit()) {
            let index = selection.parse::<usize>().unwrap_or(0);
            monitors.get(index).or_else(|| monitors.first())?
        } else {
            monitors
                .iter()
                .find(|monitor| monitor.primary)
                .or_else(|| monitors.first())?
        };
        Some(PhysRect {
            x: chosen.x as i32,
            y: chosen.y as i32,
            width: chosen.width as u32,
            height: chosen.height as u32,
        })
    }

    pub fn compositing(&self) -> bool {
        let atom = match self.atom(&format!("_NET_WM_CM_S{}", self.screen)) {
            Some(atom) => atom,
            None => return true,
        };
        self.conn
            .get_selection_owner(atom)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
            .map(|reply| reply.owner != x11rb::NONE)
            .unwrap_or(true)
    }

    pub fn focused_window(&self) -> Option<u32> {
        let reply = self.conn.get_input_focus().ok()?.reply().ok()?;
        if reply.focus <= 1 {
            None
        } else {
            Some(reply.focus)
        }
    }

    /// 当前指针相对于指定窗口的位置（物理像素）。
    pub fn pointer_in_window(&self, window: Window) -> Option<(i32, i32)> {
        let pointer = self.conn.query_pointer(self.root).ok()?.reply().ok()?;
        let translated = self
            .conn
            .translate_coordinates(self.root, window, pointer.root_x, pointer.root_y)
            .ok()?
            .reply()
            .ok()?;
        Some((translated.dst_x as i32, translated.dst_y as i32))
    }

    pub fn window_exists(&self, window: u32) -> bool {
        self.conn
            .get_window_attributes(window)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
            .is_some()
    }

    pub fn set_input_focus(&self, window: Option<u32>) {
        match window {
            Some(window) => {
                let _ = self
                    .conn
                    .set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME);
            }
            None => {
                let _ =
                    self.conn
                        .set_input_focus(InputFocus::NONE, x11rb::NONE, x11rb::CURRENT_TIME);
            }
        }
        let _ = self.conn.flush();
    }
}
