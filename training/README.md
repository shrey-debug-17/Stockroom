# Training a box-count model (YOLOv8n)

Stockroom counts boxes with fixed rules: it finds the white labels. Every time someone uses
**Fix the box count**, the photo and the boxes they marked are kept as training data. This
folder trains a YOLOv8n detection model on that data and checks whether it counts better.

It runs on your own computer, not on the server. A GPU is much faster; Google Colab's free GPU
works too.

## Steps

1. **Download the data.** In Stockroom, open **Team**, then **Box-count training data**, and
   click **Download training data (zip)**. Only the team owner sees this.
2. **Install** (Python 3.9 or newer), once:
   ```
   cd training
   pip install -r requirements.txt
   ```
3. **Make the dataset:**
   ```
   python prepare.py path\to\stockroom-box-training-YYYY-MM-DD.zip
   ```
   Boxes added by tapping are a fixed size, not fitted to the label, so each one is fitted to
   the white label under it. Look through `dataset/preview/`: grey is the mark as drawn, yellow
   is what the model learns from.
4. **Train:**
   ```
   python train.py
   ```
   On a laptop without a GPU, try `python train.py --epochs 30 --imgsz 640` first.
   Results go to `runs/boxes/`, and the best model to `models/boxes-yolov8n.pt` and `.onnx`.
5. **With under about 100 photos**, check it this way instead of step 4 and 6:
   ```
   python crossval.py
   ```
   It trains 3 models, each checked on the photos it didn't see, so every photo counts once.
   Then `python train.py --all` makes the final model from every photo.
6. **Compare with the app:**
   ```
   python evaluate.py
   ```
   It prints, for the photos kept back from training, how often the model and the app get the
   exact count.

## How much data

- Under 100 corrected photos: a first model trains, but its numbers are rough.
- A few hundred: a fair test.
- Photos from different stacks, lights and products matter more than many photos of one stack.
- Cover every kind of photo the team takes: tall stacks, a single box up close, and boxes
  seen end-on inside an open carton. The model can't count a kind it never saw.

## When the model wins

If the model is clearly more accurate, the next step is running `models/boxes-yolov8n.onnx` in
the phone's browser (onnxruntime-web) in place of the label finder, keeping the app's rules as
a fallback. That is a change to the app, not part of this folder.

## Storage

While training data is being collected, corrected photos are not deleted after 72 hours. When
you are done, deploy the `stockroom-restore-72h` folder: corrected photos are then deleted 72
hours after upload like all counted photos. Download the training data before that.
