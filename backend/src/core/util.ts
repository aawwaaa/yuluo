export function dateid() {
  const date = new Date()
  return date.getFullYear().toString().slice(2)
    + ["Jan", "Feb", "Mar", "Apr", "May", "June", "July", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()]
    + date.getDate()
}

export function datetimeid() {
  const date = new Date()
  return dateid() + "-"
    + date.getHours().toString().padStart(2, '0')
    + date.getMinutes().toString().padStart(2, '0')
    + date.getSeconds().toString().padStart(2, '0')
}

export function datetimeidpath() {
  const date = new Date()
  return dateid() + "/"
    + date.getHours().toString().padStart(2, '0')
    + date.getMinutes().toString().padStart(2, '0')
    + date.getSeconds().toString().padStart(2, '0')
}