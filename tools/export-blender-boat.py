"""用Blender离线生成船体高/低精度GLB，运行方法见MODEL_SETUP.md。"""
import argparse
import hashlib
import json
import struct
import sys
from pathlib import Path

import bpy
import numpy as np


# 网页主体采用银灰色铝合金；值为线性 RGB，保留各材质原有金属度与粗糙度。
WEB_SILVER_COLORS = {
    "Alu_silver": [0.44, 0.46, 0.49, 1],
    "Alu_checker_plate": [0.40, 0.42, 0.45, 1],
    "Hatch_alu": [0.43, 0.45, 0.48, 1],
    "Alu_polished": [0.64, 0.67, 0.71, 1],
    "Weld_bead": [0.36, 0.38, 0.41, 1]
}


def socket_value(socket, generated, local):
    """把源雷达环的物体坐标/Z/Map Range/Color Ramp材质烘焙为线性顶点颜色。"""
    count = len(generated)
    if not socket.is_linked:
        return np.broadcast_to(np.asarray(socket.default_value), (count,) + np.asarray(socket.default_value).shape)
    link = socket.links[0]
    node, output = link.from_node, link.from_socket
    if node.type == 'TEX_COORD' and output.name == 'Generated':
        return generated
    if node.type == 'TEX_COORD' and output.name == 'Object' and node.object is None:
        return local
    if node.type == 'SEPXYZ':
        return socket_value(node.inputs[0], generated, local)[:, 'XYZ'.index(output.name)]
    if node.type == 'MAP_RANGE' and node.data_type == 'FLOAT':
        value = socket_value(node.inputs['Value'], generated, local)
        low, high = node.inputs['From Min'].default_value, node.inputs['From Max'].default_value
        factor = (value - low) / max(1e-12, high - low)
        if node.clamp:
            factor = np.clip(factor, 0, 1)
        return node.inputs['To Min'].default_value + factor * (node.inputs['To Max'].default_value - node.inputs['To Min'].default_value)
    if node.type == 'VALTORGB':
        factor = socket_value(node.inputs[0], generated, local)
        ramp = node.color_ramp
        positions = [element.position for element in ramp.elements]
        colors = np.asarray([element.color for element in ramp.elements])
        if ramp.interpolation == 'CONSTANT':
            return colors[np.clip(np.searchsorted(positions, factor, side='right') - 1, 0, len(colors) - 1)]
        if ramp.interpolation != 'LINEAR':
            raise ValueError('Unsupported color ramp interpolation: ' + ramp.interpolation)
        return np.column_stack([np.interp(factor, positions, colors[:, axis]) for axis in range(4)])
    raise ValueError('Unsupported linked base color: ' + node.name + '/' + output.name)


def triangle_budget(name, count):
    """只简化高密度部件，小型螺栓/支架仍保留；不删除任何可见船体部件。"""
    if name == 'GEO-tower':
        return min(count, 28000)
    if name == 'GEO-thruster':
        return min(count, 16000)
    if count > 10000:
        return min(count, 5000 if name == 'GEO-rails' else 2500)
    if count > 2000:
        return min(count, 2200 if name == 'GEO-hull' else 1400)
    return count


def write_glb(target, document, binary):
    document['buffers'] = [{'byteLength': len(binary)}]
    description = json.dumps(document, ensure_ascii=True, separators=(',', ':')).encode('utf8')
    description += b' ' * (-len(description) % 4)
    binary += b'\0' * (-len(binary) % 4)
    size = 28 + len(description) + len(binary)
    target.write_bytes(struct.pack('<III', 0x46546C67, 2, size)
                       + struct.pack('<II', len(description), 0x4E4F534A) + description
                       + struct.pack('<II', len(binary), 0x004E4942) + binary)
    return size


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--output', type=Path, default=Path(__file__).resolve().parents[1] / 'public/assets')
    parser.add_argument('--waterline', type=float, default=0.18)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    source = args.source.resolve()
    bpy.ops.wm.open_mainfile(filepath=str(source), load_ui=False)
    original = sorted((o for o in bpy.context.scene.objects if o.type == 'MESH' and o.visible_get() and not o.hide_render), key=lambda o: o.name)
    if not original:
        raise ValueError('Source scene has no visible boat meshes')
    deps = bpy.context.evaluated_depsgraph_get()
    axis_matrix = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1]
    source_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    meshes, minimum, maximum = [], np.full(3, np.inf), np.full(3, -np.inf)
    for obj in original:
        mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(deps), preserve_all_data_layers=True, depsgraph=deps)
        mesh.calc_loop_triangles()
        local = np.empty((len(mesh.vertices), 3), dtype=np.float32)
        mesh.vertices.foreach_get('co', local.reshape(-1))
        matrix = np.asarray(obj.matrix_world, dtype=np.float64)
        world = local @ matrix[:3, :3].T + matrix[:3, 3]
        minimum, maximum = np.minimum(minimum, world.min(axis=0)), np.maximum(maximum, world.max(axis=0))
        meshes.append((obj, mesh, len(mesh.loop_triangles), local.min(axis=0), local.max(axis=0)))
    # 固定两档共用的显示边界，减面后不会因微小边界误差改变船体大小、旋转中心或水线。
    bounds = {'min': [float(minimum[0]), float(minimum[2]), float(-maximum[1])],
              'max': [float(maximum[0]), float(maximum[2]), float(-minimum[1])]}
    args.output.mkdir(parents=True, exist_ok=True)
    summaries = []
    for quality in ['high', 'low']:
        document = {
            'asset': {'version': '2.0', 'generator': 'UnmannedBoat Blender boat exporter', 'extras': {
                'source': source.name, 'sourceSha256': source_hash, 'quality': quality, 'bodyFinish': 'silver',
                'bodyAxes': 'X forward, Y port, Z up', 'waterlineY': args.waterline,
                'waterlineNote': 'Display effect only; not a measured draft', 'normalizationBounds': bounds,
            }},
            'scene': 0, 'scenes': [{'nodes': [0]}],
            'nodes': [{'name': 'BoatFinalV8', 'matrix': axis_matrix, 'children': []}],
            'meshes': [], 'materials': [], 'bufferViews': [], 'accessors': [],
        }
        binary, materials, report = bytearray(), {}, []

        def accessor(array, kind, component, target):
            while len(binary) % 4:
                binary.append(0)
            index = len(document['bufferViews'])
            document['bufferViews'].append({'buffer': 0, 'byteOffset': len(binary), 'byteLength': array.nbytes, 'target': target})
            binary.extend(array.tobytes())
            entry = {'bufferView': index, 'componentType': component, 'count': len(array), 'type': kind}
            if kind == 'VEC3':
                entry.update(min=array.min(axis=0).tolist(), max=array.max(axis=0).tolist())
            document['accessors'].append(entry)
            return len(document['accessors']) - 1

        def material_index(mat):
            name = mat.name if mat else 'Default'
            if name in materials:
                return materials[name]
            principled = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None) if mat and mat.use_nodes else None
            color = list(principled.inputs['Base Color'].default_value) if principled else list(mat.diffuse_color) if mat else [0.7, 0.7, 0.7, 1]
            colored = bool(principled and principled.inputs['Base Color'].is_linked)
            entry = {'name': name, 'doubleSided': True, 'pbrMetallicRoughness': {
                'baseColorFactor': WEB_SILVER_COLORS.get(name, [1, 1, 1, 1] if colored else color),
                'metallicFactor': principled.inputs['Metallic'].default_value if principled else 0,
                'roughnessFactor': principled.inputs['Roughness'].default_value if principled else 0.6,
            }}
            if name == 'Alu_checker_plate' and quality == 'high':
                entry['extras'] = {'boatSurface': 'checkerPlate'}
            document['materials'].append(entry)
            materials[name] = len(document['materials']) - 1
            return materials[name]

        for obj, source_mesh, source_count, local_min, local_max in meshes:
            mesh, temporary = source_mesh, None
            budget = triangle_budget(obj.name, source_count)
            if quality == 'low' and budget < source_count:
                temporary = bpy.data.objects.new('EXPORT-' + obj.name, source_mesh.copy())
                bpy.context.scene.collection.objects.link(temporary)
                modifier = temporary.modifiers.new('BoatLowDetail', 'DECIMATE')
                modifier.ratio = budget / source_count
                modifier.use_collapse_triangulate = True
                bpy.context.view_layer.update()
                evaluated = temporary.evaluated_get(bpy.context.evaluated_depsgraph_get())
                mesh = evaluated.to_mesh()
            mesh.calc_loop_triangles()
            count = len(mesh.loop_triangles)
            vertices = np.empty((len(mesh.vertices), 3), dtype=np.float32)
            triangles, loops = np.empty((count, 3), dtype=np.int32), np.empty((count, 3), dtype=np.int32)
            normal = np.empty((len(mesh.loops), 3), dtype=np.float32)
            slots = np.empty(count, dtype=np.int32)
            mesh.vertices.foreach_get('co', vertices.reshape(-1))
            mesh.loop_triangles.foreach_get('vertices', triangles.reshape(-1))
            mesh.loop_triangles.foreach_get('loops', loops.reshape(-1))
            mesh.loop_triangles.foreach_get('material_index', slots)
            mesh.corner_normals.foreach_get('vector', normal.reshape(-1))
            matrix = np.asarray(obj.matrix_world, dtype=np.float64)
            world = vertices @ matrix[:3, :3].T + matrix[:3, 3]
            transformed_normals = normal @ np.linalg.inv(matrix[:3, :3])
            transformed_normals /= np.maximum(1e-12, np.linalg.norm(transformed_normals, axis=1)[:, None])
            primitives = []
            for slot in sorted(set(slots.tolist())):
                mask = slots == slot
                faces, corners = triangles[mask], loops[mask]
                if np.linalg.det(matrix[:3, :3]) < 0:
                    faces, corners = faces[:, ::-1], corners[:, ::-1]
                mat = source_mesh.materials[slot] if slot < len(source_mesh.materials) else None
                index = material_index(mat)
                shader = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None) if mat and mat.use_nodes else None
                colored = shader is not None and shader.inputs['Base Color'].is_linked
                for offset in range(0, len(faces), 20000):
                    selected, selected_corners = faces[offset:offset + 20000].reshape(-1), corners[offset:offset + 20000].reshape(-1)
                    arrays = [world[selected], transformed_normals[selected_corners]]
                    if colored:
                        generated = (vertices[selected] - local_min) / np.maximum(1e-12, local_max - local_min)
                        arrays.append(socket_value(shader.inputs['Base Color'], generated, vertices[selected])[:, :3])
                    # 以位置+拆分法线焊接，保留硬边而非按顶点位置盲目平滑。
                    values, inverse = np.unique(np.concatenate(arrays, axis=1).astype('<f4'), axis=0, return_inverse=True)
                    attributes = {'POSITION': accessor(values[:, :3].copy(), 'VEC3', 5126, 34962),
                                  'NORMAL': accessor(values[:, 3:6].copy(), 'VEC3', 5126, 34962)}
                    if colored:
                        attributes['COLOR_0'] = accessor(values[:, 6:9].copy(), 'VEC3', 5126, 34962)
                    primitives.append({'attributes': attributes, 'indices': accessor(inverse.astype('<u2'), 'SCALAR', 5123, 34963), 'material': index})
            mesh_index = len(document['meshes'])
            document['meshes'].append({'name': obj.name, 'primitives': primitives})
            document['nodes'][0]['children'].append(len(document['nodes']))
            document['nodes'].append({'name': obj.name, 'mesh': mesh_index})
            report.append({'name': obj.name, 'sourceTriangles': source_count, 'triangles': count})
            print(json.dumps({'quality': quality, **report[-1]}), flush=True)
            if temporary:
                evaluated.to_mesh_clear()
                temporary_mesh = temporary.data
                bpy.data.objects.remove(temporary, do_unlink=True)
                bpy.data.meshes.remove(temporary_mesh)
        total = sum(entry['triangles'] for entry in report)
        document['asset']['extras'].update(triangles=total, objectCount=len(report), meshReport=report)
        target = args.output / f'boat_final_v8_{quality}.glb'
        size = write_glb(target, document, binary)
        summaries.append({'quality': quality, 'triangles': total, 'bytes': size, 'objects': len(report), 'primitives': sum(len(m['primitives']) for m in document['meshes'])})
    (args.output / 'boat-final-v8-manifest.json').write_text(json.dumps({'source': source.name, 'sourceSha256': source_hash, 'bodyFinish': 'silver', 'variants': summaries}, indent=2) + '\n', encoding='utf8')
    print(json.dumps({'variants': summaries}), flush=True)


if __name__ == '__main__':
    main()
