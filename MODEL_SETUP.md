# 网页 V8 船模、两档船体画质与缩略图

当前 Web 使用用户提供的 `boat_final_v8.blend`。三维姿态、单船概览和驾驶页的三维预览复用同一模型查看器，设备卡片显示新模型实际渲染的透明 PNG。部署直接使用已导出的 GLB，服务器不需要 Blender，也不用上传原始 `.blend`。

Web `v1.83.1` 将船壳、甲板、舱盖、舷边、栏杆及焊缝调整为银灰色铝合金，高/低两档与设备卡片缩略图同步。各部件继续使用原有金属度和粗糙度，以保留抛光栏杆、甲板与船壳的表面差别；塔架、设备和推进器沿用各自配色。

## 选择船体画质

在“三维船体姿态”下方的 **船体画质** 中选择：

| 船体画质 | 资源 | 文件大小 | 三角形 | 用途 |
| --- | --- | ---: | ---: | --- |
| 低 · 轻量（默认） | `public/assets/boat_final_v8_low.glb` | 2,051,492 B，约 1.96 MiB | 61,264 | 手机、集显与日常监测 |
| 高 · 精细 | `public/assets/boat_final_v8_high.glb` | 26,512,700 B，约 25.28 MiB | 1,075,659 | 需要观察完整几何细节的电脑 |

两档都保留全部20个船体部件、11种材质和双推进器。高画质保留源场景经修改器求值后的全部可见三角网格、拆分法线、金属/粗糙度及雷达环渐变色，主体使用上述银灰配色，并增加甲板防滑纹路的轻量着色近似；低画质重点简化塔架、推进器、栏杆等密集网格，面数减少约94.3%，保留主要轮廓与部件。保留源法线以区分圆滑表面与硬边，雷达环的程序化颜色离线转换为顶点色；Blender灯光、摄影机和HDRI环境不导入网页，网页仍使用现有光照与水面。

旁边的 **渲染** 低/中/高仍调节Canvas分辨率及动画刷新节拍，**水面** 和 **动画** 开关独立。船体画质只选择船体模型，不改变这几个设置。

首次只请求低画质资源；选择高画质后才下载高精度GLB。成功选择保存在本浏览器，刷新可恢复，切回本页已载入的档位复用解析缓存。切换保持观察视角、当前IMU姿态和偏航归零状态；新船体准备完成后再回收旧GPU资源，加载失败则保留原船体。“重载模型”会重新请求当前档位的文件。

`public/assets/boat-final-v8-manifest.json` 记录源文件SHA-256、两档面数/大小、对象数及 `bodyFinish: silver` 网页配色标记，便于重新导出后核对；它不参与设备通信。

## 坐标、尺寸与水线

源文件按米建模，X正向为船头、Y正向为左舷、Z正向向上。船体及推进器装配包围盒约长3.201 m、宽1.470 m、高1.118 m。导出根节点统一转换为glTF `(X,Z,-Y)`，与当前IMU姿态换基相同，不再额外旋转模型。

两档使用同一份 `asset.extras.normalizationBounds`，以相同中心和比例归一化；减面造成的不足毫米级边界变化不影响切换时的大小和旋转中心。显示水线 `asset.extras.waterlineY` 默认0.18 m，随几何归一化，水面保持水平。该水线只用于显示效果，不代表实测吃水或浮力仿真。

所有primitive不超过60,000个顶点并使用uint16索引，兼容WebGL 1；不需要运行时压缩解码器、额外3D库或外部纹理。

## 从 Blender 源文件重新导出

安装 Blender 4.2 或更高兼容版本，建议使用对应LTS的最新修订版。Blender自带Python和NumPy，普通系统Python不能直接运行此脚本。原始 `.blend` 由使用者单独保留，在Web工程目录运行：

```powershell
& 'C:\Program Files\Blender Foundation\Blender 4.2\blender.exe' --background --factory-startup --disable-autoexec --threads 2 --python-exit-code 1 --python tools/export-blender-boat.py -- --source 'D:\stm32\test\boat_final_v8.blend' --output public/assets
npm.cmd run build
node tools/render-boat-preview.cjs 42 25 public/assets/boat-final-v8-preview.png high
```

Linux用本机 `blender`、`npm` 替换命令路径；`--source` 指向本地源文件。导出在内存副本中应用减面，不修改或另存原始 `.blend`；仅导出当前场景中可见且允许渲染的网格。高精度保留完整网格，低精度按部件预算减面，脚本同时输出两档GLB和清单。可用 `--waterline 0.18` 单独调整显示水线，重新导出后两档一致。

脚本的 `WEB_SILVER_COLORS` 指定网页主体5种铝合金材质的线性RGB配色，重新导出自动沿用银灰效果。调整颜色后应同步生成缩略图。

缩略图脚本使用本机无界面Chrome和实际WebGL渲染器，暂时监听 `127.0.0.1` 随机端口，结束后关闭服务与浏览器。可指定不同视角和档位：

```bash
CHROME_PATH=/usr/bin/google-chrome node tools/render-boat-preview.cjs 42 25 public/assets/boat-final-v8-preview.png high
node tools/render-boat-preview.cjs 125 20 .test-output/boat-v8-low-preview.png low
```

## 验证

```bash
npm run build
node --test tests/boat-final-model.test.cjs tests/boat-quality.test.cjs tests/boat-model.test.cjs tests/core.test.cjs
npm run test:model:browser
```

覆盖两档来源/几何/法线/渐变色、坐标和水线一致性、非均匀缩放法线、按需加载、切换保持姿态及相机、旧请求失效、失败保留原模型、重载与偏好恢复；Chrome专项覆盖真实控件、IMU数据联动、GPU回收和320/375px深浅布局。

`node build-bundle.js --sync` 不覆盖网页专用 `glbModel.js`、`boatRenderer.js` 或静态模型文件；普通发布不需要运行Blender转换，也不包含本地离线工具目录。

## 旧版 URDF 模型（兼容保留）

以下为此前 `boat_ros1_jnu_motors_v6` 模型的转换流程，旧GLB和缩略图保留用于兼容回归；当前界面使用上述V8资源。

### 旧版资源

- `public/assets/boat_jnu_motors_v6.glb`：约 3 MB，22 个独立网格、26 个装配实例，实际绘制约 18.7 万个三角形。保留深蓝船身、两侧校标、双 RTK、雷达、IMU、设备支架、电池和双推进器。
- `public/assets/boat-jnu-preview.png`：640 × 280 透明缩略图。
- `tools/convert-ros-boat.py`、`tools/simplify-boat-mesh.mjs`：离线转换工具。
- `tools/render-boat-preview.cjs`：通过实际 WebGL 渲染器生成缩略图。

普通部署直接使用已转换的文件，执行 `npm ci --omit=dev` 和 `npm run build` 即可，服务器不需要 ROS、Python、减面工具或 Chrome。

### 重新生成旧版

在网页工程目录运行。需要 Python 3、NumPy、Node.js 和转换后的原始 ROS 包；只生成缩略图时还需要本机 Chrome。

```powershell
python -m pip install numpy
npm.cmd install --prefix .test-output/model-tools --no-audit --no-fund --ignore-scripts --save-exact meshoptimizer@1.3.0
python tools/convert-ros-boat.py --urdf ../boat_ros1_jnu_motors_v6/boat_description/urdf/boat.urdf
npm.cmd run build
node tools/render-boat-preview.cjs
```

Linux 使用 `python3`、`npm` 替换以上命令。原始 ROS 包不属于 Web 运行依赖，需要自行放到相邻目录，或通过 `--urdf` 指定位置。转换器依据 URDF 的材质、visual、固定关节和 mesh scale 装配，读取同目录中与 DAE 同名的二进制 STL；不会导入碰撞体、惯性框或 Gazebo 插件。

减面依赖安装在被 Git 忽略的 `.test-output/model-tools`，不会加入服务器运行依赖。其他位置可使用 `--meshoptimizer /path/to/meshoptimizer/index.js`。转换器会打印各部件的源/目标面数与减面误差，并将报告写入 GLB 元数据。

默认 Chrome 路径为 Windows 常用安装位置；不同路径可设置 `CHROME_PATH`。例如 Linux：

```bash
CHROME_PATH=/usr/bin/google-chrome node tools/render-boat-preview.cjs
```

可用 `node tools/render-boat-preview.cjs 125 20 .test-output/boat-preview.png` 指定相机方位角、俯角和输出位置。脚本仅临时监听本机随机端口，结束后退出服务及 Chrome。

### 旧版坐标与显示

URDF 使用米，STL 使用毫米；严格按 `scale="0.001 0.001 0.001"` 缩放。船体坐标为 X 向船头、Y 向左舷、Z 向上；GLB 根节点一次性变换为 `(X,Z,-Y)`，与现有 IMU 姿态换基一致。船长 2.8 m，含校标最大宽约 1.4556 m；推进器按原装配位置安装，中心间距 0.484 m。

在指定误差内减面，校标为 0.04 mm、船体大网格为 0.35 mm、设备及推进器为 0.15 mm；这些是减面算法的误差阈值，不是实际加工或测量精度。几何保留硬边与曲面平滑；单个 primitive 不超过 65536 个顶点，使用 uint16 索引适配 WebGL 1，无需压缩解码器或额外 3D 库。

`asset.extras.waterlineY` 为 glTF 世界坐标中的显示水面高度，本模型设为 0.05 m。加载器随包围盒归一化水线，水面保持水平、船体跟随 IMU 旋转。该数值仅用于视觉吃水效果，不代表实测吃水或浮力仿真。无水线元数据的旧模型沿用原默认位置。

`node build-bundle.js --sync` 仅同步共享工具及参数快照；网页专属模型、缩略图、`glbModel.js` 与 `boatRenderer.js` 独立维护，避免再次被小程序旧模型覆盖。

```bash
node --test tests/boat-model.test.cjs tests/core.test.cjs
npm run test:browser
```
