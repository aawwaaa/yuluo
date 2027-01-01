//! 应用图标：把 `icon.svg` 渲染成 Slint 图片。
//!
//! Slint 没有启用 svg 解码特性（`slint` 的 feature 列表里没有对应开关），
//! 所以这里用 `resvg` 自己把矢量图光栅化，再交给 `slint::Image` 使用。
//! 托盘图标和窗口图标共用同一份 `.svg`，避免出现两套图标资源。

/// 仓库根目录的 `icon.svg`（plan2.md 指定）。
const ICON_SVG: &[u8] = include_bytes!("../icon.svg");

/// 输入框右侧的功能按钮图标。
const CAP_SVG: &[u8] = include_bytes!("../res/cap.svg");

/// 托盘图标的建议像素尺寸。实际尺寸由桌面环境再缩放，给大一点更清晰。
pub const TRAY_ICON_SIZE: u32 = 64;

/// 把 `icon.svg` 渲染成 `size × size` 的 Slint 图片。
///
/// 失败（svg 损坏、尺寸非法）返回 `None`，调用方应降级处理：
/// 没有托盘的图标就没有托盘，不能因此崩掉整个客户端。
pub fn render_svg(svg: &[u8], size: u32) -> Option<slint::Image> {
    if size == 0 {
        return None;
    }

    let tree = resvg::usvg::Tree::from_data(svg, &resvg::usvg::Options::default()).ok()?;
    let source = tree.size();
    let extent = source.width().max(source.height());
    if !(extent.is_finite() && extent > 0.0) {
        return None;
    }

    let mut pixmap = resvg::tiny_skia::Pixmap::new(size, size)?;
    let scale = size as f32 / extent;
    let transform = resvg::tiny_skia::Transform::from_scale(scale, scale);
    resvg::render(&tree, transform, &mut pixmap.as_mut());

    // tiny-skia 的像素是预乘 alpha 的 RGBA8，正好对应 Slint 的预乘格式。
    let buffer =
        slint::SharedPixelBuffer::<slint::Rgba8Pixel>::clone_from_slice(pixmap.data(), size, size);
    Some(slint::Image::from_rgba8_premultiplied(buffer))
}

/// 把 `icon.svg` 渲染成 `size × size` 的 Slint 图片。
pub fn render(size: u32) -> Option<slint::Image> {
    render_svg(ICON_SVG, size)
}

/// 输入框功能按钮（取景框）图标。
pub fn cap_icon(size: u32) -> Option<slint::Image> {
    render_svg(CAP_SVG, size)
}

/// 托盘图标（渲染失败时返回 `None`）。
pub fn tray_icon() -> Option<slint::Image> {
    render(TRAY_ICON_SIZE)
}
