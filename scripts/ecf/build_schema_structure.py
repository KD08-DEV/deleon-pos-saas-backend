#!/usr/bin/env python3
"""Genera services/ecf/schema/structure.json a partir de los XSD compilables de la DGII.

El generador genérico de e-CF usa este archivo en tiempo de ejecución para saber el
orden de las etiquetas, cuáles son obligatorias, cuántas veces se repiten y qué
formato tiene cada campo, sin tener que leer los XSD en cada factura.

Uso (desde la raíz del backend):  python3 scripts/ecf/build_schema_structure.py
Volver a ejecutarlo cada vez que cambie un XSD en services/ecf/xsd/compilables.
"""
import hashlib
import json
import os
import sys
import xml.etree.ElementTree as ET

XS = "{http://www.w3.org/2001/XMLSchema}"
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
XSD_DIR = os.path.join(ROOT, "services", "ecf", "xsd", "compilables")
OUT = os.path.join(ROOT, "services", "ecf", "schema", "structure.json")
KEYS = ["31", "32", "33", "34", "41", "43", "44", "45", "46", "47", "RFCE32", "ACECF", "ARECF", "ANECF"]
FACETS = ["length", "minLength", "maxLength", "totalDigits", "fractionDigits",
          "minInclusive", "maxInclusive", "minExclusive", "maxExclusive"]


def occurs(el, attr):
    value = el.get(attr)
    if value is None:
        return 1
    return -1 if value == "unbounded" else int(value)


def simple_type_def(st):
    restriction = st.find(XS + "restriction")
    if restriction is None:
        raise ValueError("simpleType sin restriction no soportado")
    out = {"base": restriction.get("base")}
    enums = [e.get("value").strip() for e in restriction.findall(XS + "enumeration")]
    if enums:
        out["enumerations"] = enums
    patterns = [p.get("value") for p in restriction.findall(XS + "pattern")]
    if patterns:
        out["patterns"] = patterns
    for facet in FACETS:
        node = restriction.find(XS + facet)
        if node is not None:
            out[facet] = node.get("value").strip()
    return out


def type_ref(defn, types):
    digest = hashlib.sha256(json.dumps(defn, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:16]
    types[digest] = defn
    return digest


def build_node(el, named, types, path):
    name = el.get("name")
    node = {"n": name, "min": occurs(el, "minOccurs"), "max": occurs(el, "maxOccurs")}
    complex_type = el.find(XS + "complexType")
    inline_simple = el.find(XS + "simpleType")
    if complex_type is not None:
        sequence = complex_type.find(XS + "sequence")
        if sequence is None or len(complex_type) != 1:
            raise ValueError(f"{path}/{name}: solo se soporta complexType con una secuencia")
        children = []
        for child in sequence:
            tag = child.tag.replace(XS, "")
            if tag == "element":
                children.append(build_node(child, named, types, f"{path}/{name}"))
            elif tag == "any":
                children.append({"any": True, "min": occurs(child, "minOccurs"), "max": occurs(child, "maxOccurs")})
            elif tag in ("annotation",):
                continue
            else:
                raise ValueError(f"{path}/{name}: construcción {tag} no soportada")
        node["c"] = children
    elif inline_simple is not None:
        node["t"] = type_ref(simple_type_def(inline_simple), types)
    else:
        type_name = el.get("type")
        if not type_name:
            raise ValueError(f"{path}/{name}: elemento sin tipo")
        if type_name.startswith("xs:"):
            node["t"] = type_ref({"base": type_name}, types)
        elif type_name in named:
            node["t"] = named[type_name]
        else:
            raise ValueError(f"{path}/{name}: tipo {type_name} no encontrado")
    return node


def main():
    types = {}
    schemas = {}
    for key in KEYS:
        file = os.path.join(XSD_DIR, f"{key}.xsd")
        raw = open(file, "rb").read()
        tree = ET.fromstring(raw)
        named = {}
        for st in tree.findall(XS + "simpleType"):
            named[st.get("name").strip()] = type_ref(simple_type_def(st), types)
        roots = tree.findall(XS + "element")
        if len(roots) != 1:
            raise ValueError(f"{key}: se esperaba un único elemento raíz")
        schemas[key] = {
            "sha256_compilable": hashlib.sha256(raw).hexdigest(),
            "root": build_node(roots[0], named, types, ""),
        }
    out = {"version": 1, "schemas": schemas, "types": dict(sorted(types.items()))}
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, separators=(",", ":"))
        fh.write("\n")
    print(f"structure.json: {len(schemas)} esquemas, {len(types)} tipos, {os.path.getsize(OUT)} bytes")


if __name__ == "__main__":
    sys.exit(main())
