# Training a box-count model (YOLOv8n)

Stockroom counts boxes with a YOLOv8n model trained on the team's own photos, and with fixed
rules where the model sees nothing or can't run. Every time someone uses **Fix the box count**,
the photo and the boxes they marked are kept as training data. This folder trains the next model
on that data, checks whether it counts better, and puts it into the app.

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
   python prepare.py path\to\stockroom-box-training-YYYY-MM-DD.zip --model models\boxes-yolov8n.pt
   ```
   Boxes added by tapping are a fixed size, so each one is fitted to the item that the current
   model sees there, or else to the white label under it. Photos of one stack stay together, and
   every training photo gets a changed copy (turned, darker, blurred). Look through `dataset/preview/`: grey is the mark as drawn, yellow
   is what the model learns from.
4. **Train:**
   ```
   python train.py
   ```
   Results go to `runs/boxes/`, and the best model to `models/boxes-yolov8n.pt`.
5. **With under about 300 photos**, check it this way instead of step 4 and 6:
   ```
   python crossval.py
   ```
   It trains 4 models, each checked on the photos it didn't see, so every photo counts once.
   Then `python train.py --all` makes the final model from every photo.
6. **Compare with the app:**
   ```
   python evaluate.py
   ```
   It prints, for the photos kept back from training, how often the model and the app get the
   exact count.
7. **If the model wins, put it into the app:**
   ```
   python for_phone.py models\boxes-yolov8n.pt
   ```
   It writes `client/src/ocr/items-model.bin`. Commit and push that file to deploy it.

## How much data

- Under 100 corrected photos: a first model trains, but its numbers are rough.
- A few hundred: a fair test.
- Photos from different stacks, lights and products matter more than many photos of one stack.
- Cover every kind of photo the team takes: tall stacks, a single box up close, and boxes
  seen end-on inside an open carton. The model can't count a kind it never saw.

## Licence

YOLOv8 is made by Ultralytics under AGPL-3.0, and so are models trained with it. Using them in
software whose source isn't open needs an Enterprise licence from Ultralytics.

## Storage

While training data is being collected, corrected photos are not deleted after 72 hours. When
you are done, deploy the `stockroom-restore-72h` folder: corrected photos are then deleted 72
hours after upload like all counted photos. Download the training data before that.
