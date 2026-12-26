"""GTK form, buttons and drag-and-drop. Prints one JSON line per effect a person could see."""
import json, sys
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gdk, GLib, Gtk

def emit(event, **data):
    print(json.dumps({"event": event, **data}), flush=True)

window = Gtk.Window(title="CU Linux Fixture")
window.set_default_size(700, 640)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=16)
window.add(box)
fields = []
for name in ["First name", "Last name", "Email", "Company", "City"]:
    entry = Gtk.Entry(placeholder_text=name)
    fields.append((name, entry))
    box.add(entry)
submit = Gtk.Button(label="Submit")
status = Gtk.Label(label="Not submitted")
def submitted(_):
    # The result shows late, the way a real app answers after a round trip.
    emit("submit", values=[entry.get_text() for _, entry in fields])
    GLib.timeout_add(180, lambda: status.set_text("Submitted") or emit("shown") or False)
submit.connect("clicked", submitted)
clear = Gtk.Button(label="Clear")
def cleared(_):
    for _, entry in fields: entry.set_text("")
    status.set_text("Not submitted"); emit("clear")
clear.connect("clicked", cleared)
box.add(submit); box.add(status); box.add(clear)

target = [Gtk.TargetEntry.new("text/plain", 0, 0)]
source = Gtk.Button(label="Drag me")
source.drag_source_set(Gdk.ModifierType.BUTTON1_MASK, target, Gdk.DragAction.COPY)
source.connect("drag-data-get", lambda _w, _c, data, _i, _t: data.set_text("payload", -1))
drop = Gtk.Label(label="Drop here"); drop.set_size_request(-1, 90)
drop.drag_dest_set(Gtk.DestDefaults.ALL, target, Gdk.DragAction.COPY)
drop.connect("drag-data-received", lambda _w, _c, _x, _y, data, _i, _t: emit("drop", text=data.get_text()))
box.add(source); box.add(drop)
window.connect("destroy", Gtk.main_quit)
window.show_all(); window.move(20, 20)

def places():
    found = {}
    for name, widget in fields + [("submit", submit), ("clear", clear), ("source", source), ("drop", drop)]:
        a = widget.get_allocation()
        x, y = widget.translate_coordinates(window, 0, 0)
        found[name] = [x + a.width // 2, y + a.height // 2]
    emit("ready", places=found, origin=list(window.get_window().get_origin())[1:])
    return False
GLib.timeout_add(500, places)
Gtk.main()
