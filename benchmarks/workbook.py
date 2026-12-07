"""Bounded XLSX artifacts using only Python's standard library."""
import json
import math
from pathlib import Path
import sys
import zipfile
from xml.etree import ElementTree as ET

NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
ET.register_namespace("", NS)


def column(index):
    result = ""
    while index:
        index, remainder = divmod(index - 1, 26)
        result = chr(65 + remainder) + result
    return result


def write_workbook(source, destination):
    data = json.loads(source.read_text())
    sheets = data["sheets"]
    if not 1 <= len(sheets) <= 20:
        raise ValueError("Provide one to twenty worksheets")
    names = set()
    count = 0
    documents = {}
    book = ET.Element(f"{{{NS}}}workbook")
    sheet_list = ET.SubElement(book, f"{{{NS}}}sheets")
    for index, sheet in enumerate(sheets, 1):
        name = sheet["name"]
        if not isinstance(name, str) or not 1 <= len(name) <= 31 or any(c in name for c in "[]:*?/\\") or name.lower() in names:
            raise ValueError("Invalid or duplicate worksheet name")
        names.add(name.lower())
        ET.SubElement(sheet_list, f"{{{NS}}}sheet", {"name": name, "sheetId": str(index), f"{{{REL}}}id": f"rId{index}"})
        document = ET.Element(f"{{{NS}}}worksheet")
        rows = ET.SubElement(document, f"{{{NS}}}sheetData")
        for row_index, values in enumerate(sheet["rows"], 1):
            if row_index > 10000 or not isinstance(values, list) or len(values) > 256:
                raise ValueError("Worksheet dimensions exceed limits")
            row = ET.SubElement(rows, f"{{{NS}}}row", {"r": str(row_index)})
            for col_index, value in enumerate(values, 1):
                count += 1
                if count > 50000:
                    raise ValueError("Workbook exceeds 50,000 cells")
                if value is None:
                    continue
                cell = ET.SubElement(row, f"{{{NS}}}c", {"r": column(col_index) + str(row_index)})
                if isinstance(value, bool):
                    cell.set("t", "b")
                    ET.SubElement(cell, f"{{{NS}}}v").text = "1" if value else "0"
                elif isinstance(value, (int, float)) and math.isfinite(value):
                    ET.SubElement(cell, f"{{{NS}}}v").text = str(value)
                elif isinstance(value, str) and len(value) <= 20000 and not any(ord(c) < 32 and c not in "\t\r\n" for c in value):
                    # Exact text, including leading '='. Never execute model data
                    # as spreadsheet formulas or external workbook references.
                    cell.set("t", "inlineStr")
                    text = ET.SubElement(ET.SubElement(cell, f"{{{NS}}}is"), f"{{{NS}}}t")
                    text.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
                    text.text = value
                else:
                    raise ValueError("Cells must be bounded strings, finite numbers, booleans or null")
        documents[f"xl/worksheets/sheet{index}.xml"] = ET.tostring(document, encoding="utf-8", xml_declaration=True)
    documents["xl/workbook.xml"] = ET.tostring(book, encoding="utf-8", xml_declaration=True)
    documents["_rels/.rels"] = f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>'
    documents["xl/_rels/workbook.xml.rels"] = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + ''.join(f'<Relationship Id="rId{i}" Type="{REL}/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in range(1, len(sheets) + 1)) + '</Relationships>'
    documents["[Content_Types].xml"] = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' + ''.join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in range(1, len(sheets) + 1)) + '</Types>'
    with zipfile.ZipFile(destination, "x", zipfile.ZIP_DEFLATED) as archive:
        for name, document in documents.items():
            archive.writestr(name, document)


def extract_workbook(path):
    with zipfile.ZipFile(path) as archive:
        if sum(info.file_size for info in archive.infolist()) > 20_000_000:
            raise ValueError("Workbook is too large")
        book = ET.fromstring(archive.read("xl/workbook.xml"))
        output = []
        for index, sheet in enumerate(book.findall(f"{{{NS}}}sheets/{{{NS}}}sheet"), 1):
            document = ET.fromstring(archive.read(f"xl/worksheets/sheet{index}.xml"))
            cells = {}
            for cell in document.iter(f"{{{NS}}}c"):
                value = cell.findtext(f"{{{NS}}}v")
                if cell.get("t") == "inlineStr":
                    value = ''.join(cell.itertext())
                elif cell.get("t") == "b":
                    value = value == "1"
                elif value is not None:
                    value = float(value)
                cells[cell.get("r")] = value
            output.append({"name": sheet.get("name"), "cells": cells})
        return output


if __name__ == "__main__":
    if sys.argv[1] == "write":
        write_workbook(Path(sys.argv[2]), Path(sys.argv[3]))
    elif sys.argv[1] == "extract":
        print(json.dumps(extract_workbook(Path(sys.argv[2]))))
    else:
        raise ValueError("Unknown workbook operation")
